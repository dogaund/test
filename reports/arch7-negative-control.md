# ARCH7 этап 7.0 · Негативный контроль гардов (§8.4)

Сценарий: `scripts/guards/negative-controls.json`, запуск — `pnpm guard:negative`
(`scripts/guards/negative-control.mjs`). Каждая мутация вносит одно нарушение во
временную копию дерева; гард обязан завершиться с кодом 1 и тегом своего правила.

Прогон на сборке tz18-arch7-s0b (логика гардов исполнена в песочнице на
компиляторе TypeScript 5.7.3; `node` для дочернего процесса — у вас):

| Контроль | Правило | Результат |
|---|---|---|
| положительный (дерево без мутаций) | — | 0 нарушений |
| r8v-top-level-read — `export const X = DEFAULT_OBSERVATION_PATTERNS.dedup.length` в tool-classes.ts | R8+-top-level-import-read | поймано |
| r8-hub-port — `readConfig()` в manager.ts | R8+-hub-port | поймано |
| r24-lib-as-never — `({} as never)` в settings-port.ts | R24-no-unsafe-cast | поймано |
| r24-scripts-double-cast — `(1 as unknown as string)` в bench-c22-ab.mts | R24-no-unsafe-cast | поймано |
| r24-test-unmarked — `({} as never)` без пометки в tests/helpers/builders.ts | R24-no-unsafe-cast | поймано (и превышение baseline 360) |
| r25-protocol-import — `import type … from "../types"` в protocol/ | R25-layers | поймано |
| r25-config-reaches-agent — `import "./agent/classify"` в config.ts | R25-layers | поймано |
| r25-new-cycle — `import "./config"` в cache-dir.ts | R25-layers | поймано (новое ребро цикла cache-dir → config) |
| r26-second-call-site — `client.callTool({})` в bash-tool.ts | R26-single-pipeline | поймано |
| r27-missing-isolation-test — удалён tests/contracts/import-each-module.test.ts | R27-import-isolation | поймано |
| (доп.) ручной список модулей вместо обхода lib/ | R27-import-isolation | поймано |
| r25-protocol-value-import — `import "../cache-dir"` в protocol/ | R25-layers · depcruise:protocol-is-leaf | гард: поймано · dependency-cruiser: прогон у вас |
| r25-defaults-value-import — `import "../cache-dir"` в defaults/agent-limits.ts | R25-layers · depcruise:defaults-only-protocol | гард: поймано · dependency-cruiser: прогон у вас |
| r25-agent-to-delegate-service — `import "../delegate/service"` в agent/notes.ts | R25-layers · depcruise:agent-not-to-delegate-service | гард: поймано · dependency-cruiser: прогон у вас |

Для r25-config-reaches-agent и r25-new-cycle ожидаются также `depcruise:config-below-agent`
и `depcruise:no-circular`; положительный контроль dependency-cruiser — отдельная строка
вывода `pnpm guard:negative`. Эти проверки требуют установленного dependency-cruiser и
в среде сборки не исполнялись.

## Этап 7.3 (tz18-arch7-s3)

Полный прогон всех 22 мутаций в песочнице (логика гардов на TypeScript 5.7.3,
мутации вносятся в дерево и откатываются): положительный контроль до и после —
0 нарушений, **22/22 мутации пойманы своими правилами**. Новые:

| Контроль | Правило | Результат |
|---|---|---|
| r12-worker-ladder-restored — восстановлен `lib/mcp-hub/delegate/context-manager.ts` (операция `create`) | R12-no-legacy-in-core | поймано |
| r9-worker-bypasses-engine — пре-флайт `prepareWorkerContext(this)` заменён заглушкой в worker.ts | R9-single-runtime | поймано |

Часть depcruise (5 мутаций с полем `depcruise`) — по-прежнему прогон у вас.

## Этап 7.4 (tz18-arch7-s4)

Полный прогон всех 25 мутаций в песочнице (логика гардов на TypeScript 5.7.3,
мутация вносится в дерево s4 и откатывается; прогон пачками по 3–5 мутаций —
одним вызовом песочница не выдерживает памяти): положительный контроль до и
после — 0 нарушений, 0 предупреждений, **25/25 мутаций пойманы своими
правилами**. Новые (гард R32-external-driver):

| Контроль | Правило | Результат |
|---|---|---|
| r32-endpoint-over-budget — +80 строк в `lib/mcp-hub/external-endpoint.ts` (бюджет 300, §2.5) | R32-external-driver | поймано |
| r32-route-single-bearer — сверка одного Bearer (`timingSafeEqualStrings`) в `app/api/mcp/route.ts` | R32-external-driver | поймано |
| r32-driver-imports-manager — `import "../manager"` в `lib/mcp-hub/external/driver.ts` | R32-external-driver | поймано |

Часть depcruise (5 мутаций с полем `depcruise`) — по-прежнему прогон у вас.

## Этап 7.5 (tz18-arch7-s5)

Полный прогон всех **33 мутаций** в песочнице (логика гардов на TypeScript 5.7.3,
мутация вносится в дерево s5 и откатывается; три пачки по 11 мутаций, ≈10 с на
мутацию): положительный контроль до и после — 0 нарушений, 0 предупреждений,
**33/33 мутации пойманы своими правилами**.

Перенацелены (manager.ts упразднён):

| Контроль | Было | Стало | Результат |
|---|---|---|---|
| r8-hub-port — `readConfig()` в части хаба | `lib/mcp-hub/manager.ts` | `lib/mcp-hub/server-lifecycle.ts` | поймано (R8+-hub-port; попутно R33-hub-split) |
| r26-call-tool-in-hub (бывш. r26-call-tool-in-manager) — `client.callTool({})` в хабе | `lib/mcp-hub/manager.ts` | `lib/mcp-hub/hub.ts` | поймано (R26-single-pipeline) |
| r32-driver-imports-hub (бывш. r32-driver-imports-manager) — водитель импортирует хаб | `import "../manager"` | `import "../hub"` | поймано (R32-external-driver; попутно R25-layers) |

Новые (гард R33-hub-split):

| Контроль | Правило | Результат |
|---|---|---|
| r33-manager-restored — восстановлен `lib/mcp-hub/manager.ts` (операция `create`) | R33-hub-split | поймано |
| r33-lifecycle-over-budget — +строки в `server-lifecycle.ts` сверх 900 (§2.5) | R33-hub-split | поймано |
| r33-facade-over-budget — +15 строк в `hub.ts` сверх бюджета фасада 280 | R33-hub-split | поймано |
| r33-direct-settings-read-app — `readSettings()` в `app/api/dashboard/route.ts` | R33-hub-split | поймано |
| r33-direct-settings-read-bench — `readConfig()` в `scripts/bench-c22-ab.mts` | R33-hub-split | поймано |
| r33-mirror-setter — `setBashEnabled()` в фасаде `hub.ts` | R33-hub-split | поймано |
| r33-mirror-field — поле `bashEnabled` в классе `tool-directory.ts` | R33-hub-split | поймано |
| r33-part-bypasses-port — часть хаба (`server-health.ts`) импортирует `settings-snapshot` в обход порта | R33-hub-split | поймано |

Часть depcruise (5 мутаций с полем `depcruise`) — по-прежнему прогон у вас.

## Этап 7.6 (tz18-arch7-s6)

Полный прогон всех **42 мутаций** в песочнице (логика гардов на TypeScript 5.7.3,
мутация вносится в дерево s6 и откатывается): положительный контроль до и
после — 0 нарушений, 0 предупреждений, **42/42 мутации пойманы своими правилами**.

Перенацелена:

| Контроль | Было | Стало | Результат |
|---|---|---|---|
| r30-dead-experiment-name — лишнее имя в `EXPERIMENT_NAMES` | `"delta-read", "phase-checkpoint"] as const` | `"patch-syntax-check", "ttl-continuation"] as const` (реестр методик 7.6) | поймано (R30-no-dead-experiment) |

Новые (гарды R29-schema-budget, R34-core-tools; расширение R31 и R33):

| Контроль | Правило | Результат |
|---|---|---|
| r29-over-budget — `total` политики в снимке `core-schemas.json` 2816 → 3816 (> 3000) | R29-schema-budget | поймано |
| r29-too-many-visible — `visible` 18 → 21 (> 20) | R29-schema-budget | поймано |
| r29-stale-snapshot — правка `agent/system-prompt.ts` без перезаписи снимка (sha256 исходников) | R29-schema-budget | поймано |
| r29-source-dropped — из `sources` снимка убран `tool-core-set.ts` | R29-schema-budget | поймано |
| r34-overlap-not-core — заменитель в `TOOL_OVERLAPS` не из ядра (`fs__search_files`) | R34-core-tools | поймано |
| r34-agent-hybrid — агенту снова отдаётся прежний гибрид (`hybridSet`) | R34-core-tools | поймано |
| r34-wiring-not-core — `listTools` агента мимо `getAgentTools` | R34-core-tools | поймано |
| r31-alias-code-impact — инструмент опубликован под алиасом `code_impact` | R31-no-tool-alias-in-schema | поймано |
| r33-code-index-tools-over-budget — +40 строк в `hub-code-index-tools.ts` сверх 320 | R33-hub-split | поймано |

Часть depcruise (5 мутаций с полем `depcruise`) — по-прежнему прогон у вас.

## Этап 7.6b (tz18-arch7-s6b)

Полный прогон всех **45 мутаций** в песочнице (логика гардов на TypeScript 5.7.3,
мутация вносится в дерево s6b и откатывается; прогон порциями — песочница не
выдерживает 45 полных проходов гардов за один вызов): положительный контроль до
и после — 0 нарушений, 0 предупреждений, **45/45 мутаций пойманы своими правилами**.

Перенацелена:

| Контроль | Было | Стало | Результат |
|---|---|---|---|
| r30-dead-experiment-name — лишнее имя в `EXPERIMENT_NAMES` | `"patch-syntax-check", "ttl-continuation"] as const` | `"script-tools", "phase-effort", "structural-grep"] as const` (методики 7.6b) | поймано (R30-no-dead-experiment) |

Новые (гарды R30c-test-only-export и R35-economy-preset):

| Контроль | Правило | Результат |
|---|---|---|
| r30c-test-only-export-new — запись `apply-patch-tool.ts#parsePatch` в baseline `test-only-exports.json` переименована: экспорт, который используют только тесты, без записи | R30c-test-only-export | поймано |
| r35-route-resolver — роут `app/api/agent/token-economy/route.ts` снова зовёт `resolveTokenEconomy` | R35-economy-preset | поймано |
| r35-too-many-knobs — в `ECONOMY_KNOBS` 7 ручек (> 6) | R35-economy-preset | поймано |

Часть depcruise (5 мутаций с полем `depcruise`) — по-прежнему прогон у вас.

## Этап 7.8 (tz19-arch7-s8)

Разбор делегирования (`delegate/service.ts` 5 808 → 1 266, `delegate/rotation.ts` 3 987 → 1 299)
закреплён потолками R5-line-limit из критерия 7.8. Положительный контроль на дереве s8 в песочнице
(логика гардов на TypeScript 5.7.3): 0 нарушений, 0 предупреждений.

Новые:

| Контроль | Правило | Результат |
|---|---|---|
| r5-delegate-service-budget — +1 300 строк в `delegate/service.ts` (2 567 > 2 500) | R5-line-limit | поймано |
| r5-rotation-budget — +800 строк в `delegate/rotation.ts` (2 100 > 2 000) | R5-line-limit | поймано |

Итого **47 мутаций**. Прежние 45 изменённые в 7.8 файлы не затрагивают (ни одна не мутирует
`delegate/service*.ts` / `delegate/rotation*.ts`); их полный прогон и часть depcruise — у вас
(`pnpm guard:negative`).
