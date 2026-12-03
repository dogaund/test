import { describe, expect, it } from "vitest"
import { spawn } from "node:child_process"
import {
  describeSilentExit,
  describeSpawnFailure,
  explainKnownCause,
  pickStderrCause,
} from "@/lib/mcp-hub/spawn-diagnostics"

/**
 * Д65: проверяем, что отказ запуска попадёт в журнал ПРИГОДНЫМ для диагностики.
 *
 * Windows-ветку иначе с Linux-агента не проверить: EINVAL здесь не воспроизводится,
 * поэтому подаём на вход ровно тот объект ошибки, который создаёт Node, и проверяем
 * расшифровку. Тест на реальном spawn ниже закрепляет, что форма ошибки Node именно
 * такая — если она изменится в новой версии Node, тест это покажет.
 */
/**
 * Д66: закрепляем разбор ЖИВЫХ отказов, а не выдуманных.
 *
 * Строки ниже сняты дословно с настоящих серверов этого проекта: шум npm от zenith-mcp,
 * ошибка glibc от codemod, ответы chrome-devtools и playwright без браузера. Выдуманные
 * примеры тут бесполезны — именно расхождение живых формулировок вскрыло пробел.
 */
describe("Д66: из stderr выбирается причина, а не шум", () => {
  // Реальный stderr zenith-mcp: только предупреждения npm, причина отсутствует.
  const npmNoise = [
    "npm warn deprecated inflight@1.0.6: This module is not supported",
    "npm warn deprecated glob@7.2.3: Old versions of glob are not supported",
  ].join("\n")

  it("не выдаёт предупреждение npm за причину падения", () => {
    // Именно это и происходило: в журнал уходило «Old versions of glob…».
    expect(pickStderrCause(npmNoise)).toBeNull()
  })

  it("пустой stderr тоже даёт null, а не пустую строку", () => {
    expect(pickStderrCause("")).toBeNull()
    expect(pickStderrCause("   \n \n")).toBeNull()
  })

  it("отличает шумный stderr от пустого в тексте подсказки", () => {
    expect(describeSilentExit(true)).toContain("только предупреждения")
    expect(describeSilentExit(false)).toContain("stderr пуст")
    // Куда смотреть — важнее самого факта: без этого подсказка бесполезна.
    expect(describeSilentExit(true)).toContain("_logs")
  })

  it("среди осмысленных строк предпочитает похожую на ошибку, а не последнюю", () => {
    const tail = ["Traceback (most recent call last):", "ModuleNotFoundError: No module named 'mcp'", "exiting"].join(
      "\n",
    )
    expect(pickStderrCause(tail)).toBe("ModuleNotFoundError: No module named 'mcp'")
  })

  it("сохраняет причину, даже когда она вперемешку с шумом npm", () => {
    const mixed = ["npm warn deprecated glob@7.2.3: Old versions", "Error: ENOSPC: no space left on device"].join("\n")
    expect(pickStderrCause(mixed)).toContain("ENOSPC")
  })

  it("длинную строку усекает, но с явным маркером обрыва", () => {
    const long = `Error: ${"x".repeat(600)}`
    const got = pickStderrCause(long)!
    expect(got.length).toBeLessThanOrEqual(301)
    expect(got.endsWith("…")).toBe(true)
  })
})

describe("Д66: узнаваемые классы отказов объясняются", () => {
  it("glibc: называет требуемую версию и что это несовместимость среды", () => {
    // Дословно из журнала codemod.
    const real = "/lib64/libm.so.6: version `GLIBC_2.35' not found (required by .../codemod)"
    const got = explainKnownCause(real)!
    expect(got).toContain("2.35")
    expect(got).toMatch(/несовместимост/i)
  })

  it("отсутствие компилятора: предлагает --ignore-scripts", () => {
    const got = explainKnownCause("gyp ERR! stack Error: not found: make")!
    expect(got).toContain("--ignore-scripts")
  })

  it("отсутствие браузера: предупреждает, что мало одного бинаря", () => {
    // Дословный ответ chrome-devtools при вызове без Chrome в системе.
    const got = explainKnownCause("Could not find Google Chrome executable for channel 'stable'")!
    expect(got).toMatch(/библиотек/i)
  })

  // Пробел, найденный только на живой проверке: у playwright формулировка совсем иная,
  // и первый вариант шаблона её не покрывал — пояснение не добавлялось. Обобщать по
  // одному примеру было ошибкой.
  it("отсутствие браузера: распознаёт и формулировку playwright, а не только chrome", () => {
    const real =
      "Error: async initializeServer: Chromium distribution 'chrome' is not found at /opt/google/chrome/chrome"
    expect(explainKnownCause(real), "формулировка playwright осталась без пояснения").not.toBeNull()
    expect(explainKnownCause(real)!).toMatch(/библиотек/i)
  })

  it("незнакомую строку не выдумывает", () => {
    expect(explainKnownCause("Error: something entirely unfamiliar")).toBeNull()
  })
})

// ARCH5 §4.1: source-grep проверки manager.ts / server-card.tsx перенесены в
// scripts/check-architecture-guards.mjs (правило R13-structural-pins).

describe("Д65: расшифровка ошибок запуска для журнала", () => {
  const target = { command: "npx", args: ["-y", "@upstash/context7-mcp"] }

  it("EINVAL: подставляет команду, которую Node не пишет, и объясняет причину", () => {
    // Именно так выглядит ошибка Node при EINVAL: код есть, а команды в тексте НЕТ.
    const err = Object.assign(new Error("spawn EINVAL"), { code: "EINVAL", syscall: "spawn" })
    const out = describeSpawnFailure(err, target)
    expect(out, "EINVAL обязан распознаваться — это главный симптом на Windows").not.toBeNull()
    expect(out).toContain("npx")
    expect(out).toContain("cross-spawn")
    expect(out?.toLowerCase()).toContain("windows")
  })

  it("ENOENT и EACCES тоже получают действие, а не пересказ кода", () => {
    const enoent = Object.assign(new Error("spawn npx ENOENT"), { code: "ENOENT" })
    expect(describeSpawnFailure(enoent, target)).toContain("PATH")
    const eacces = Object.assign(new Error("spawn /x ENOENT"), { code: "EACCES" })
    expect(describeSpawnFailure(eacces, target)).toContain("права")
  })

  it("не трогает ошибки уже запущенного сервера", () => {
    // Иначе подсказка про запуск появлялась бы на таймаутах и протокольных сбоях,
    // сбивая диагностику в ложную сторону.
    expect(describeSpawnFailure(new Error("Connection closed"), target)).toBeNull()
    expect(describeSpawnFailure(new Error("Таймаут инициализации"), target)).toBeNull()
    // Код в чужом тексте без слова spawn не должен считаться ошибкой запуска.
    expect(describeSpawnFailure(new Error("сервер вернул EINVAL в теле ответа"), target)).toBeNull()
  })

  it("длинный список аргументов обрезается", () => {
    // У filesystem-сервера аргументов десятки: без обрезки запись журнала стала бы
    // нечитаемой, и настоящая причина утонула бы в перечне каталогов.
    const many = { command: "npx", args: Array.from({ length: 30 }, (_, i) => `/dir${i}`) }
    const out = describeSpawnFailure(Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" }), many)
    expect(out).toContain("+26 арг.")
    expect(out).not.toContain("/dir20")
  })

  it("работает и без сведений о команде", () => {
    // Ошибка может прийти до того, как конфиг разрешён в команду.
    const out = describeSpawnFailure(Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" }), null)
    expect(out).toContain("cross-spawn")
  })

  it("форма ошибки Node не изменилась: код лежит в err.code", async () => {
    // Закрепляет предположение, на котором построена расшифровка. Проверяется на
    // настоящем spawn, а не на подделке: если Node перестанет класть code, вся
    // диагностика молча выродится в исходное «spawn EINVAL».
    const err = await new Promise<NodeJS.ErrnoException>((resolve) => {
      const p = spawn("/nonexistent-binary-for-test", [])
      p.on("error", resolve)
    })
    expect(err.code).toBe("ENOENT")
    expect(describeSpawnFailure(err, target)).toContain("PATH")
  })
})
