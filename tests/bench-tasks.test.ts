import { describe, expect, it } from "vitest"

import { FIXTURE_MARK, TASKS } from "../scripts/bench-tasks.mjs"

type Task = { id: string; check: (s: string) => boolean; want: string }
const ru = TASKS.ru as Task[]
const en = TASKS.en as Task[]
const byId = (list: Task[], id: string) => list.find((t) => t.id === id)!

/**
 * Д58: сами ПРОВЕРКИ стенда — тоже код, и они уже дважды измеряли не то, что нужно.
 * Ошибка в regex тихо превращается в «модель плохая», поэтому фиксируем инварианты.
 */
describe("Д58 проверки стенда: русская морфология не должна влиять на балл", () => {
  it("формат RU: принимает любую падежную форму «Канберра»", () => {
    const check = byId(ru, "format").check
    // Живой промах: qwen3.6-27b ответил «Канберры» и получил ПРОВАЛ на regex /канберра/.
    for (const форма of ["Канберра", "Канберры", "Канберре", "Канберрой", "канберра."]) {
      expect(check(`Ответ: ${форма}`), форма).toBe(true)
    }
  })

  it("формат RU: принимает латиницу, но отвергает другой город", () => {
    const check = byId(ru, "format").check
    expect(check("Canberra")).toBe(true)
    expect(check("Сидней")).toBe(false)
    expect(check("Мельбурн")).toBe(false)
  })

  it("json RU: требует ОБА результата — сумму и перевёрнутое слово", () => {
    const check = byId(ru, "json").check
    expect(check('{"sum": 42, "word": "арог"}')).toBe(true)
    // Реальная ошибка nemotron: перестановка букв «раог» вместо «арог».
    expect(check('{"sum": 42, "word": "раог"}')).toBe(false)
    // Половина ответа — не ответ.
    expect(check('{"sum": 42}')).toBe(false)
    expect(check('{"word": "арог"}')).toBe(false)
  })

  it("json EN: та же строгость", () => {
    const check = byId(en, "json").check
    expect(check('{"sum": 42, "word": "kcor"}')).toBe(true)
    expect(check('{"sum": 41, "word": "kcor"}')).toBe(false)
    expect(check('{"sum": 42, "word": "rock"}')).toBe(false)
  })

  it("инструмент RU/EN: код обманки не принимается за верный", () => {
    for (const list of [ru, en]) {
      const check = byId(list, "tool").check
      expect(check("Код: ZR-7714")).toBe(true)
      // В фикстуре лежат ещё два ящика: ответ не от «омеги» — провал, а не удача.
      expect(check("Код: QK-1180")).toBe(false)
      expect(check("Код: MV-3092")).toBe(false)
      // Угаданный «похожий» код тоже не проходит.
      expect(check("Код: ZR-7715")).toBe(false)
    }
  })

  it("инструмент RU/EN: задача просит инструмент и подставляемый путь", () => {
    for (const [lang, list] of Object.entries({ ru, en })) {
      const t = byId(list, "tool") as Task & { tools?: string[]; task: string }
      // Без белого списка воркер не получит grep_files и задача измеряла бы догадку.
      expect(t.tools, lang).toContain("grep_files")
      // Абсолютный путь подставляет харнесс: хардкод сломался бы у другого владельца.
      expect(t.task, lang).toContain(FIXTURE_MARK)
    }
  })

  it("у каждой задачи есть id, текст, check и ожидаемое значение", () => {
    for (const [lang, list] of Object.entries({ ru, en })) {
      for (const t of list) {
        expect(typeof t.id, lang).toBe("string")
        expect(typeof t.check, `${lang}/${t.id}`).toBe("function")
        expect(t.want, `${lang}/${t.id}`).toBeTruthy()
        // Пустая строка не должна проходить проверку: иначе молчащий воркер получил бы OK.
        expect(t.check(""), `${lang}/${t.id} на пустой строке`).toBe(false)
      }
    }
  })
})
