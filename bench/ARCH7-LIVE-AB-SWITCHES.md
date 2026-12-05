# Переключатели методик X1–X12 для живого A/B (ARCH7 §8.3)

Этот документ отвечает на главный нерешённый вопрос инструмента
`scripts/arch7-live-ab.mjs`: **чем именно `config.arms.A`/`config.arms.B`
включают и выключают конкретную методику**. Сам скрипт сознательно не знает
имён флагов методик (см. `bench/README.md`) — это выбор пользователя, как и в
`bench/run.mjs`. Ниже — результат статического чтения кода (ripgrep +
построчное чтение), БЕЗ единого живого прогона: сам факт «переключатель
работает» не протестирован реальным вызовом LLM, только прочитан в коде.

## Как это устроено на уровне кода

- `lib/mcp-hub/agent/experiments.ts:22` — `const RAW = () => process.env.MCP_HUB_EXPERIMENT ?? ""`.
  `MCP_HUB_EXPERIMENT` — **список имён методик через запятую** (`"mask-batches,ttl-continuation"`),
  а НЕ `MCP_HUB_EXPERIMENT_<ИМЯ>=1` для каждой методики по отдельности. Пример
  `MCP_HUB_EXPERIMENT_MASK_BATCHES=1` в прежней версии `bench/README.md` —
  **выдуман документацией и не существует в коде**; заменён ниже на реальный
  механизм (см. раздел «Что было неверно в README»).
- `lib/mcp-hub/agent/experiments.ts:26` — `const EXCLUSIVE = () => process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE === "1"`.
  Это реальный, второй, отдельный флаг (не суффикс первого): если он `"1"`,
  эффективный список методик — **ТОЛЬКО** то, что перечислено в
  `MCP_HUB_EXPERIMENT`, без подмешивания `DEFAULT_EXPERIMENTS`/`settings.json`
  (`agent/experiments.ts:50-54` `experimentEnabled()`, `:59-62` `enabledExperiments()`).
- `lib/mcp-hub/defaults/experiments.ts:23-25` — `EXPERIMENT_NAMES` — полный список
  допустимых имён методик. Имя, не входящее в этот список, в `MCP_HUB_EXPERIMENT`
  тихо игнорируется (`experimentEnabled()` сверяет через `known.has`/explicit
  `.includes`), поэтому опечатка в конфиге не упадёт с ошибкой — отсюда важность
  сверки имён именно по этому файлу.
- `lib/mcp-hub/defaults/experiments.ts:43-44` — `DEFAULT_EXPERIMENTS` — 9 методик,
  включённых по умолчанию (когда в `settings.json` нет поля `experiments`, что и
  есть случай «заводской `mcp-servers.json` без изменений» из протокола живого
  замера): `bash-filter, loop-guard, lazy-tools, agent-compact-tools, delta-read,
  mask-batches, lazy-threshold, patch-syntax-check, ttl-continuation`.

**Поэтому во всех конфигах ниже обе руки A/B держат на `MCP_HUB_EXPERIMENT_EXCLUSIVE=1`
и явно перечисляют полный целевой набор методик** — это гарантирует одинаковое,
воспроизводимое поведение независимо от того, что лежит в `settings.json` у
хаба исполнителя, и изолирует ровно одну переменную (саму методику X<n>), а не
весь набор экспериментов сразу (как того требует протокол §8.3 п.7 — «задача
делегирования одной переменной»).

## Таблица X1–X12

| X<n> | methodology (scripts/arch7-ab-lib.mjs) | Переключатель | Цитата (файл:строка) | Файл конфига |
|---|---|---|---|---|
| X1 | `mask-batches` | `MCP_HUB_EXPERIMENT` (включает/выключает имя `mask-batches`) | `lib/mcp-hub/agent/experiments.ts:22,26,50-54`; потребитель — `lib/mcp-hub/agent/core/policy/build.ts:72` (`clearAtLeast: experiments.maskBatches ? row.clearAtLeast : 0`) | `bench/arch7-ab.config.X1.json` |
| X2 | `lazy-threshold` | `MCP_HUB_EXPERIMENT` (имя `lazy-threshold`) | `lib/mcp-hub/agent/experiments.ts:22,26,50-54`; имя в списке `lib/mcp-hub/defaults/experiments.ts:23-25` | `bench/arch7-ab.config.X2.json` |
| X3 | `repo-map-state` | `MCP_HUB_EXPERIMENT` (имя `repo-map-state`) | потребитель — `lib/mcp-hub/agent/core/turn-engine.ts:268` (`cfg.runtime.experiments.repoMapState`) | `bench/arch7-ab.config.X3.json` |
| X4 | `script-tools` | `MCP_HUB_EXPERIMENT` (имя `script-tools`) | потребитель — `lib/mcp-hub/hub-builtin-tools.ts:42,46,64` (`ExperimentTools.handles/runScript`) | `bench/arch7-ab.config.X4.json` |
| X5 | `read-window-200` — **удалена 2026-12-05** | — (имя убрано из списка методик; старые сохранённые настройки читаются, окно `read_file_range` осталось 120) | — | — (конфиги удалены) |
| X6 | `patch-syntax-check` | `MCP_HUB_EXPERIMENT` (имя `patch-syntax-check`) | в `ARCH7_76_DEFAULT_ON`, `lib/mcp-hub/defaults/experiments.ts:36` | `bench/arch7-ab.config.X6.json` |
| X7 | `phase-effort` | `MCP_HUB_EXPERIMENT` (имя `phase-effort`) | потребитель — `lib/mcp-hub/agent/core/turn-engine.ts:378,436` (`s.config.runtime.experiments.phaseEffort`) | `bench/arch7-ab.config.X7.json` |
| X8 | `ttl-continuation` | `MCP_HUB_EXPERIMENT` (имя `ttl-continuation`) | потребитель — `lib/mcp-hub/agent/core/turn-commit.ts:172` (`run.config?.runtime.experiments.ttlContinuation`) | `bench/arch7-ab.config.X8.json` |
| X9 (explore-scout) | `explore-scout` | `MCP_HUB_EXPERIMENT` (имя `explore-scout`); `FROZEN_EXPERIMENTS` НЕ блокирует явный env-флаг (блокирует только legacy-нормализацию сохранённых списков в `normalizeSavedExperiments()`) | потребитель — `lib/mcp-hub/agent/core/tool-ingest.ts:160` (`ctx.config.runtime.experiments.exploreScout`) | `bench/arch7-ab.config.X9-explore-scout.json` (запуск с `--methodology explore-scout`) |
| X9 (phase-checkpoint) | `phase-checkpoint` | `MCP_HUB_EXPERIMENT` (имя `phase-checkpoint`) | потребитель — `lib/mcp-hub/agent/core/session-tools.ts:43`, `lib/mcp-hub/agent/core/policy/build.ts:70,82` | `bench/arch7-ab.config.X9-phase-checkpoint.json` (запуск с `--methodology phase-checkpoint`) |
| X10 | `structural-grep` | `MCP_HUB_EXPERIMENT` (имя `structural-grep`) | потребитель — `lib/mcp-hub/hub-builtin-tools.ts:221` (`this.experiments.structuralMatcher(args)`) | `bench/arch7-ab.config.X10.json` |
| X11 | `null` (не методика experiments.ts) | **Не существовал до этого раунда.** Реальный механизм — `project.settings.hooks` (`lib/mcp-hub/pipeline/hooks-format.ts`, `validateProjectHooks`; API уже принимал его: `lib/mcp-hub/agent/store.ts:159`). Клиентского проброса не было — добавлен `MCP_BENCH_HOOKS` в `bench/hub-agent.mjs:28-29` (см. ниже) | `lib/mcp-hub/agent/store.ts:159`; `bench/hub-agent.mjs:28-29` (новое, бенч-тулинг, НЕ `lib/mcp-hub/**`) | `bench/arch7-ab.config.X11.json` |
| X12 | `null` (не методика experiments.ts, базовый режим чата) | `MCP_BENCH_MODE` (уже существующий переключатель — `quality` = Q, любое другое значение = E) | `bench/hub-agent.mjs:32` (`tokenEconomy: process.env.MCP_BENCH_MODE!=='quality'`) | `bench/arch7-ab.config.X12.json` |
| X17 | `drex-context-controller` (не методика experiments.ts, бенч-клиент) | `MCP_BENCH_DREX=1` у руки B (контроллер `bench/drex-context.mjs` до первого хода, пакет — в первом сообщении); `MCP_BENCH_INDEX_WARM=1` у обеих рук (одинаковый прогрев индекса); ключ Drex — env `HUB_KEY_NACE_1` | `bench/hub-agent.mjs` (X17), `app/api/agent/projects/[id]/context-catalog/route.ts`, `lib/mcp-hub/code-index/context-catalog-op.ts`; сверка — `metrics.drex` (`verifyDrexArmDelivery`) | `bench/arch7-ab.config.X17.klio.json` (только klio) |
| X18 | `lazy-code-index` | `MCP_HUB_EXPERIMENT` (имя `lazy-code-index`): схемы code_outline/code_refs/code_search/code_symbol/repo_map не публикуются в каждом запросе, а находятся через `search_tools` | `lib/mcp-hub/tool-core-set.ts` (buildAgentCoreSet), активация `lazy-code-index` — `lib/mcp-hub/agent/core/turn-init.ts` | `bench/arch7-ab.config.X18.klio.json` |

## Ревизия 2026-12-05: удалённые методики и задачи, на которых методика срабатывает

- Удалены X5 (`read-window-200`), X15 (`merge-repeat-reads`), X16 (`truncate-expand`): код, флаги и конфиги. В `EXPERIMENTS` (scripts/arch7-ab-lib.mjs) они остались со `status: "removed"` для истории.
- Гейт срабатывания: у X2, X3, X4, X6, X10, X11, X14, X18 в `EXPERIMENTS` есть `activation: { names, minShare }`. Хаб пишет срабатывания методик (`lib/mcp-hub/agent/core/method-activations.ts`) в метрики прогона (`methodActivations`). Если в руке B метод сработал в доле прогонов меньше `minShare`, `scripts/arch7-live-ab.mjs` останавливает замер с причиной `activation-missing`, а не выдаёт ложный вердикт «эффекта нет».

| X | Что мешало срабатыванию | Что изменено |
|---|---|---|
| X2 | схемы сторонних инструментов в бенче < 10K токенов — порог lazy-threshold не достигался | обе руки `MCP_BENCH_BIG_SCHEMA=1`: бенч подключает MCP-сервер `bench/fixtures/big-schema-mcp.mjs` (18 инструментов, ≈ 15,8K токенов схем) и удаляет его после прогона; рука A — без lazy-tools/lazy-threshold |
| X3 | фикстуры 1–4 файла; индекс не успевал построиться — repo_map не попадал в `<state>` | задачи `explore-1…6` (`bench/explore-fixtures.mjs`, проект ~45 файлов: trace/rename/signature); обе руки `MCP_BENCH_INDEX_WARM=1` |
| X4 | агрегировать было нечего; результат чтения нумерован — JSON.parse в скрипте падал | задачи `aggregate-1…6` (`bench/aggregate-fixtures.mjs`, 24 файла данных); в песочнице `tools.read(path)` — сырой текст; описание run_script называет случай «нужен только итог» |
| X6 | сильная модель не писала синтаксически сломанные файлы | задачи `syntax-1…6` (`bench/syntax-fixtures.mjs`); замер на слабой модели NVIDIA локально |
| X10 | grep_files почти не звался | те же `explore-1…6` (переименование с псевдонимами/реэкспортами — случай ast-поиска); `MCP_BENCH_INDEX_WARM=1` |
| X11 | вывод хука терялся у строковых результатов встроенных инструментов (apply_patch); matcher не ловил `fs__write_file`; новые (неотслеживаемые) файлы не проверялись | `appendText` (`lib/mcp-hub/pipeline/stages/hooks.ts`) дописывает вывод и к строке; matcher `(.*__)?(apply_patch\|edit_file\|write_file\|replace_content\|replace_in_file)`; команда хука берёт и `git ls-files --others` |
| X14 | quality-режим: компакция не срабатывала никогда (compressions = 0) | обе руки `MCP_BENCH_MODE=economy` + `MCP_BENCH_ECONOMY_PATCH` (ручной порог компакции ≈ 50K, профиль восстанавливается после прогона); задачи stress/long/context |
| X18 | замер «индекс выключен» мерил не то | методика `lazy-code-index`: схемы инструментов кодового индекса — лениво через `search_tools` |

Для X1–X10 и обеих веток X9 переключатель — **существующий, непеределанный**
код: `process.env.MCP_HUB_EXPERIMENT` читается в `lib/mcp-hub/agent/experiments.ts`
без каких-либо правок в этом раунде. Для X12 переключатель — тоже существующий
код (`bench/hub-agent.mjs`, строка была в файле до этого раунда). **Только для
X11** понадобилась правка — и она ограничена `bench/hub-agent.mjs` (см. ниже),
`lib/mcp-hub/**` не тронут.

## Правка для X11 (bench/hub-agent.mjs, НЕ lib/mcp-hub/**)

До этого раунда `bench/hub-agent.mjs` отправлял в `PATCH /api/agent/projects/:id`
только `confirmMode`, `poolMode`, `maxIterations`, `turnInputBudget` — поле
`hooks` не прокидывалось, хотя сервер (`lib/mcp-hub/agent/store.ts:159`,
`updateProject`) уже умел принимать и валидировать его через
`validateProjectHooks` (`lib/mcp-hub/pipeline/hooks-format.ts`). Без этого у
X11 не было вообще никакого переключателя — ни готового флага методики (его и
не может быть: `methodology: null` в `scripts/arch7-ab-lib.mjs` именно это и
означает), ни способа passed-through настройки хуков из конфига живого A/B.

Добавлено (по образцу уже существующих `MCP_BENCH_REASONING`/`MCP_BENCH_TURN_BUDGET`):

```js
const hooksRaw = process.env.MCP_BENCH_HOOKS
await api(`/api/agent/projects/${project.id}`, { settings: { confirmMode: "auto", poolMode: "worker",
  maxIterations: ..., ...(turnBudget), ...(hooksRaw ? { hooks: JSON.parse(hooksRaw) } : {}) } }, "PATCH")
```

`MCP_BENCH_HOOKS` — JSON-строка формата `ProjectHooks`
(`lib/mcp-hub/pipeline/hooks-format.ts`: `{ "PostToolBatch": [{ "matcher": "*",
"hooks": [{ "type": "command", "command": "...", "timeout": 60 }] }] }`).
`bench/arch7-ab.config.X11.json` arm B задаёт такую переменную с примером
команды-линтера (`node --check` по изменённым `.js/.ts` файлам из `git diff`) —
**это пример, а не гарантированно рабочий линтер для всех фикстур задач**:
перед реальным прогоном проверьте, что команда подходит фикстурам `bench/tasks`
(языку кода в них), и при необходимости замените на свой линтер проекта.
Хук выполняется через `spawn(hook.command, { shell: true, cwd: project.dir })`
(`lib/mcp-hub/pipeline/hooks.ts`, `runHookCommand`) — пайпы/`xargs` работают.

**Не протестировано живым прогоном** — только прочитано в коде и собрано по
аналогии с уже работающими `MCP_BENCH_REASONING`/`MCP_BENCH_TURN_BUDGET`.

## Что было неверно в прежней версии bench/README.md

Пример конфига в `bench/README.md` (до правки в этом раунде) показывал:

```json
"B": { "env": { "MCP_BENCH_MODE": "quality", "MCP_HUB_EXPERIMENT_MASK_BATCHES": "1" } }
```

Переменной `MCP_HUB_EXPERIMENT_MASK_BATCHES` в коде **не существует** — это
собственное изобретение документации, не found by ripgrep ни в одном `.ts`-файле
`lib/mcp-hub/**`. Единственный реальный механизм —
`MCP_HUB_EXPERIMENT=mask-batches` (список имён через запятую) +
опционально `MCP_HUB_EXPERIMENT_EXCLUSIVE=1`. `bench/README.md` исправлен в
этом же раунде (раздел «Живой A/B методик X1–X12»).

## Запуск каждого X<n>

```bash
# X1..X8, X10 — одна команда на экспериемент:
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X1.json  --experiment X1
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X2.json  --experiment X2
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X3.json  --experiment X3
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X4.json  --experiment X4
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X5.json  --experiment X5
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X6.json  --experiment X6
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X7.json  --experiment X7
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X8.json  --experiment X8
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X10.json --experiment X10

# X9 — два отдельных прогона (methodology — массив из двух строк в arch7-ab-lib.mjs):
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X9-explore-scout.json    --experiment X9 --methodology explore-scout
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X9-phase-checkpoint.json --experiment X9 --methodology phase-checkpoint

# X11 — переключатель заведён в этом раунде (см. выше); требует правки bench/hub-agent.mjs (уже внесена).
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X11.json --experiment X11

# X12 — режим E/Q, переключатель уже существовал (bench/hub-agent.mjs:32).
node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.X12.json --experiment X12

# Добавьте --update-report, чтобы применить решение к REPORT-ARCH7-AB.md (без флага — только предпросмотр).
```

Перед первым запуском задайте ключи и сетевой доступ, нужные провайдерам из
`llm-providers.json` (id `google`, модель `gemini-3.6-flash`, supportsCache:
true; id `nvidia`, модель `nvidia/nemotron-3.5-super-vl-120b-a12b`,
supportsCache: false) — ключи уже лежат в `llm-providers.json`, не трогались и
не обсуждались в этом раунде по решению пользователя. Хаб должен быть поднят и
слушать `MCP_BENCH_HUB_URL` (по умолчанию `http://127.0.0.1:3000`), как в
остальных живых замерах `bench/README.md`.

## Итог: что найдено, а что нет

- **Найден и подтверждён статическим чтением кода** переключатель для X1–X10
  (обе ветки X9) и X12 — 11 из 12 строк таблицы §8.3 (12 если считать X9 одной
  строкой, 13 если считать обе методики X9 отдельно).
- **Не существовало до этого раунда** — X11: не было ни флага методики (его и
  не должно быть, `methodology: null`), ни клиентского проброса `hooks` в
  `bench/hub-agent.mjs`. Добавлена минимальная, безопасная правка ТОЛЬКО в
  `bench/hub-agent.mjs` (бенч-тулинг, не `lib/mcp-hub/**`) — без неё живой A/B
  для X11 был бы невозможен в принципе.
- Ни один из переключателей **не проверен живым прогоном** (вызовом реальной
  модели) — только статическим чтением кода, как и во всех предыдущих раундах
  этой серии.

## Дополнительно найденная и исправленная ошибка: `{{root}}` не подставлялся

При чтении `scripts/arch7-live-ab.mjs` обнаружено, что `{{root}}` в
`arms.<A|B>.command` (используется и в примере `bench/README.md`, и в формате,
которым пользуется весь этот раунд) **не был частью `values`**, которую
`runLive()` использует для подстановки `{{...}}`-шаблонов (строка 157 до
правки): `values = { workspace, prompt, model, provider, maxIterations }` —
без `root`. Шаблон `/\{\{(\w+)\}\}/g` при отсутствии ключа подставлял `""`, то
есть команда `["node", "{{root}}/bench/hub-agent.mjs"]` превращалась в `node
/bench/hub-agent.mjs` (путь от корня файловой системы, а не от корня
репозитория) — любой живой прогон с таким конфигом упал бы с `ENOENT`,
независимо от содержимого `env`. Это была ошибка самого `scripts/arch7-live-ab.mjs`
(не `lib/mcp-hub/**`), не обнаруженная ранее, потому что живой прогон никогда
не выполнялся ни в одном из прошлых раундов (`--dry` эту ветку кода не
затрагивает). Исправлено минимально: `root` добавлен в `values` (та же
переменная модуля, что уже используется для `REPORT_PATH`/`verify.sh`). Все 13
файлов конфига в этом раунде рассчитаны на исправленную версию скрипта.

---

## S21 (2026-11-29): канал доставки руки ИСПРАВЛЕН — раздел выше описывает НЕРАБОТАВШИЙ механизм

**Главный дефект s20 (ТЗ S21 §2.16, Д16).** Раздел выше честно описывал код
своего времени, но сам механизм **не доставлял руку в хаб**:

- `MCP_HUB_EXPERIMENT` задаётся в окружении **клиента** `bench/hub-agent.mjs`
  (env руки из `config.arms.<A|B>.env`), а читается — в процессе **хаба**
  (`lib/mcp-hub/agent/experiments.ts`, `process.env`). Хаб запускается один раз
  (`pnpm start`) и общий для обеих рук; переменные окружения клиента до него
  **не доходят**. Обе руки всех X1–X10 (включая X9a/X9b) работали на
  `DEFAULT_EXPERIMENTS` хаба — 11 из 13 строк s20 были **A/A-прогонами**.
- Работали только X11 (хуки через `project.settings.hooks` — PATCH) и X12
  (`tokenEconomy` через PATCH) — единственные переключатели, шедшие через API.

**Новый канал (S21).** Приоритет «проект → env → пользователь»:

1. `settings.experiments` проекта (`{ list: string[], exclusive: boolean }`,
   тип `AgentProjectSettings.experiments`, валидация `validateProjectExperiments`
   в `lib/mcp-hub/agent/store.ts` — неизвестное имя → HTTP 400, а не тихий A/A).
2. `bench/hub-agent.mjs` передаёт `MCP_HUB_EXPERIMENT` клиента через
   `PATCH /api/agent/projects/:id` (тот же канал, что `hooks`/`maxIterations`)
   и **фатально падает**, если хаб не принял список (сверка ответа PATCH).
3. Флаги хода — `experimentFlagsFromProject()` в
   `lib/mcp-hub/agent/core/policy/settings-snapshot.ts` (проектное
   переопределение → `snapshotFromSettings` → `buildTurnConfig`), а состав
   инструментов хода — `session.toolsForTurn` применяет `experimentAgentTools`
   с флагами проекта (`run_script` у X4-руки B, `grep_files` mode "ast" у X10).
4. Хаб испускает событие **`effective-config`** в начале хода
   (`turn-init.ts`): `{ experiments, tokenEconomy, reasoningEffort,
   maxIterations, hooks }`. Стенд кладёт его в `metrics.effectiveConfig`,
   `arch7-live-ab.mjs` сверяет с конфигом руки: расхождение → прогон
   `failureClass: "config"`, эксперимент стоп с `reasonCode: "config-invalid"`.
5. До старта — детектор одинаковых рук: совпадение `MCP_HUB_EXPERIMENT`/
   `MCP_BENCH_HOOKS`/`MCP_BENCH_MODE` у A и B → отказ («руки не различаются»).
   `X0` (A/A-калибровка, `bench/arch7-ab.config.X0.json`) пускается с `aaMode`.

## В каком процессе читается каждый переключатель (S21)

| Переключатель | Задаётся | Читается | Канал доставки в хаб |
|---|---|---|---|
| `MCP_HUB_EXPERIMENT` (+`_EXCLUSIVE`) | env руки (конфиг) | **хаб** (experiments.ts) | `PATCH settings.experiments` (S21) |
| `MCP_BENCH_HOOKS` (X11) | env руки | **клиент** → хаб | `PATCH settings.hooks` |
| `MCP_BENCH_MODE` (X12, Q/E) | env руки | **клиент** → хаб | `PATCH chat.tokenEconomy` |
| `MCP_BENCH_MAX_ITERATIONS` | env клиента (runLive) | **клиент** → хаб | `PATCH settings.maxIterations` |
| `MCP_BENCH_REASONING` | env руки | **клиент** → хаб | `PATCH chat.reasoningEffort` |

## Метрики живого A/B: откуда берутся и когда честный null (S21)

| Метрика | Откуда (событие/поле) | Когда null/недоступна |
|---|---|---|
| `effectiveInputTokens` | `inputTokens`+кэш-поля × коэффициенты **servedBy**-провайдера (Д8) | servedBy не собран → null (не «из конфига», как в s20) |
| `inputTokens`/`cacheRead…` | агрегат чата `tokenUsage` | никогда (иначе failureClass: infra) |
| `requestUsage[]` | событие `request-usage` (Д3) на каждый запрос | пусто у прогонов до S21 |
| `continuationCacheHitRate` | `requestUsage` c `kind:"auto-continuation"` (Д3) | нет автопродолжений в прогоне |
| `servedBy[]` | `request-usage.providerId/model` (Д8) | прогон до S21 |
| `effectiveConfig` | событие `effective-config` (Д16) | прогон до S21 → вердикты раунда недействительны |
| `failedEdits` | tool-end единым блоком (Д2; в s20 всегда 0) | filesUnknown (не parsable вызовы) |
| `guardViolations` | tool-end текст deny стадии guards | нет deny |
| `verifyOutputTokens` (X11) | hookVerifyTokens по tool-end result | нет хуков у руки (Д4: у A они теперь есть) |
| `explorationCallsBeforeFirstEdit` (X3/X10) | tool-start классификация | filesUnknown |
| `unknownToolCalls` (Д20) | tool-end «неизвестный инструмент» | нет галлюцинаций |
| `censored` (Д20) | `endReason ∈ {iteration-limit, budget, loop-guard}` | endReason неизвестен |
| `iterationLimit` (Д21) | нота движка «достигнут предел итераций (N)» | ход не упирался в лимит |
| `doneEvent` (Д21) | последнее событие `done` (turnOutcome) | поток оборван |
| `engineRequests` (Д21) | `requestUsage` c kind ≠ auxiliary | прогон до S21 |

## Умолчания НЕ менялись (S21, РП-4)

Вопреки рекомендации отчёта s20 (Д-3 исходного аудита) **ни одна методика не
включена и не выключена по умолчанию в s21**: `ARCH7_76_DEFAULT_ON` остался как
в s19(4). Причина: единственный источник решений о включении — живой A/B на
исправленном стенде (РП-5), а вердикты s20 недействительны (Д16: руки A/A,
таблица пересчёта `reports/arch7-ab/s21-recompute/RECOMPUTE-S20.md`). Включение
`mask-batches` по вердикту s20 было бы исполнением неисправимого измерения.
