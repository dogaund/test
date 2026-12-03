import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

/**
 * Защита инварианта «хаб слушает только loopback».
 *
 * Замерено на живом сервере: при привязке к 0.0.0.0 запрос из локальной сети
 * (100.64.142.118) успешно прочитал /api/config, забрал оттуда Bearer-токен,
 * включил bashEnabled и выполнил команду через run_command. Это был полный
 * захват машины.
 *
 * Причина: guardDashboardRequest в api-guard.ts считает запрос удалённым только
 * по заголовкам Cloudflare (cf-connecting-ip/cf-ray). Запрос из локальной сети
 * их не несёт, поэтому проходит как «локальный дашборд». Единственное, что
 * реально отсекает соседей по сети, — привязка сокета к 127.0.0.1.
 *
 * Наружу хаб выставляется не привязкой, а туннельным шлюзом
 * (lib/mcp-hub/tunnel-gateway.ts): cloudflared указывает на шлюз, а тот
 * пропускает только /api/mcp. Поэтому loopback-привязка туннель не ломает —
 * шлюз и приложение общаются внутри машины.
 *
 * Тест сторожит именно скрипты запуска: молчаливый возврат к 0.0.0.0 (или
 * потеря флага -H) снова открыл бы описанную выше цепочку.
 */
const LOOPBACK_FLAG = /-H\s+127\.0\.0\.1/

describe("привязка хаба к сетевому интерфейсу", () => {
  const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as {
    scripts: Record<string, string>
  }

  for (const script of ["dev", "start"]) {
    it(`скрипт "${script}" слушает только loopback`, () => {
      const cmd = pkg.scripts[script]
      expect(cmd, `в package.json нет скрипта ${script}`).toBeTruthy()
      expect(cmd, `${script} должен запускаться с -H 127.0.0.1, иначе хаб виден из локальной сети`).toMatch(
        LOOPBACK_FLAG,
      )
    })

    it(`скрипт "${script}" не привязан к 0.0.0.0`, () => {
      expect(pkg.scripts[script]).not.toMatch(/0\.0\.0\.0/)
    })
  }

  it("туннельный шлюз выставляет наружу только /api/mcp", () => {
    // Если в allowlist шлюза добавят управляющий путь, loopback-привязка перестанет
    // спасать: туннель пробросит его наружу в обход всей защиты.
    const src = readFileSync(resolve(process.cwd(), "lib/mcp-hub/tunnel-gateway.ts"), "utf8")
    const match = src.match(/const ALLOWED_PATHS = new Set\((\[[^\]]*\])\)/)
    expect(match, "не найден список ALLOWED_PATHS в tunnel-gateway.ts").toBeTruthy()
    const paths = JSON.parse(match![1].replace(/'/g, '"')) as string[]
    expect(paths).toEqual(["/api/mcp"])
  })
})
