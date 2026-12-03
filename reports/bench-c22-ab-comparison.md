# A/B-сравнение tz13-c22 (§8.3)

Режим: offline-deterministic; задач: 12; срезы: A (Baseline, E-механики выключены), C (Full c22), D-<механика> (абляция).

| Срез | Эфф. оплачиваемые токены | simulatedLlmSteps | delta-read | skeletons | phase-checkpoints |
|---|---:|---:|---:|---:|---:|
| A | 739344 | 48 | 0 | 12 | 0 |
| C | 428896 | 48 | 21 | 6 | 3 |
| D-explore-scout | 428896 | 48 | 21 | 6 | 3 |
| D-delta-read | 739849 | 48 | 0 | 12 | 3 |
| D-code-bundle | 428896 | 48 | 21 | 6 | 3 |
| D-phase-checkpoint | 428391 | 48 | 21 | 6 | 0 |
| D-ast-skeleton | 428896 | 48 | 21 | 6 | 3 |
| D-post-patch-status | 428896 | 48 | 21 | 6 | 3 |

**Baseline → Full c22: −42% эффективных оплачиваемых входных токенов.**

| Механика | Токены без неё | Вклад | Вердикт |
|---|---:|---:|---|
| explore-scout | 428896 | +0% | DISABLE |
| delta-read | 739849 | +72.5% | KEEP |
| code-bundle | 428896 | +0% | DISABLE |
| phase-checkpoint | 428391 | +-0.1% | DISABLE |
| ast-skeleton | 428896 | +0% | DISABLE |
| post-patch-status | 428896 | +0% | DISABLE |

Все числа — оценки офлайн-микробенча (estimated): 0 запросов к LLM, счётчика провайдера нет.
Ворота качества (Pass@1, точность патчей, галлюцинации) проверяются отдельным явным живым раннером
с реальным транспортом и ключами (verify-scripts/context-live); результаты живого прогона
никогда не маркируются этим скриптом как offline и наоборот (аудит ARCH4 P0-05).