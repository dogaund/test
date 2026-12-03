# ТЗ-АРХ-3 · Оффлайн A/B-бенчмарк экономии (§3.2.5 / DoD §3.3.5)

Сгенерирован: 2026-11-23T16:31:39.862Z; режим: offline-детерминированный (0 запросов к LLM).

| Сценарий | Значение | Ворота DoD | Статус | Детали |
|---|---:|---|---|---|
| schema-compaction | 85.5 | ≥ 25% | PASS | сырые 4843 → сжатые 701 токенов; дублей имён: 0 |
| openai-state-cache | 98.2 | ≥ 95% | PASS | среднее байт-в-байт совпадение JSON.stringify(body.input) на шагах 2..10 (9 переходов; реальные appendEphemeralState + currentContextState) |
| skeleton-guard-range | 97.9 | > 0% (и 0 ложных перехватов узкого чтения) | PASS | 3 перехватов широких чтений; узкий limit=50 перехвачен: false |
| ast-skeleton-compaction | 99.8 | > 0% (стадия skeletons из SQLite) | PASS | история 56976 → 136 токенов; стадии: skeletons,oversized-result; AST-скелет применён: true |
| post-compaction-state-registry | 39 | ≤ 40 токенов на N (компакция) и N+1 (NOOP) | PASS | N: 39 ток. (stale-reads), N+1: 39 ток. (NOOP: true); файлов в реестре: 3 |
| delta-read | 96.4 | ≥ 40% | PASS | повторное чтение с правкой 1 строки из 600 |

**Итог: все ворота пройдены (DoD §3.3.5).**

Сценарии: schema-compaction (сжатие схем инструментов), openai-state-cache
(байт-в-байт префикс с эфемерным <state>), skeleton-guard-range (перехват
широких чтений без ложных срабатываний на узких), ast-skeleton-compaction
(AST-скелеты компакции из code-index), post-compaction-state-registry
(липкий реестр изученных файлов в <state> на итерациях N и N+1),
delta-read (дельта-чтение изменённого файла).