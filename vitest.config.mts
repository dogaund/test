import { defineConfig } from "vitest/config"
import { fileURLToPath } from "node:url"

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Аудит тестов ARCH4 (§5): профили прогона.
    //  Обязательный PR (этот конфиг, `pnpm test`): чистые unit и
    //  детерминированные интеграции — БЕЗ клиентских ключей, внешней сети
    //  после установки, скачивания весов и реальных MCP-процессов.
    //  Интеграция/nightly (`pnpm test:integration`), stress
    //  (`pnpm test:stress`) и live (`pnpm test:context:live`) — отдельные
    //  конфигурации в verify-scripts/.
    exclude: [
      "tests/integration/**",
      "tests/stress/**",
      "tests/live/**",
      "node_modules/**",
    ],
    // Всё тестируемое — серверное (node), jsdom не нужен.
    environment: "node",
    // Ускорение: пул потоков вместо процессов (замер на 60 файлах, 2 vCPU:
    // forks 116 с → threads 91 с, тот же набор падений). Изоляция модулей
    // сохраняется (isolate по умолчанию). Откат: VITEST_POOL=forks.
    pool: process.env.VITEST_POOL === "forks" ? "forks" : "threads",
    // Сетевые фейки поднимаются на 127.0.0.1 с эфемерными портами.
    testTimeout: 30_000,
    // Аудит тестов ARCH4 (§5.3): нулевые assertions запрещены — пустые кейсы
    // устранены (tool-safety, h9-assemble); причины пропусков выводятся явно
    // (ctx.skip). Фиктивный expect(true) для обхода — запрещён.
    expect: { requireAssertions: true },
    // Уводит настройки и кэш хаба во временный каталог: тесты не должны
    // затирать рабочий .mcp-hub (см. tests/setup-isolate-hub-home.ts).
    setupFiles: ["tests/setup-isolate-hub-home.ts"],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL(".", import.meta.url)),
    },
  },
})
