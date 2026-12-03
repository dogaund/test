/**
 * Гейты оси R (Д79, шаг 1) — юнит-тесты.
 *
 * Проверяем сами гейты, без сети: по той же причине, по которой TASKS вынесены
 * в bench-tasks.mjs — харнесс исполняемый и его импорт запускает прогон.
 * Каждый негативный кейс — конкретный способ «сдать экзамен не думая», который
 * гейт обязан ловить: пропуск поля, перестановка этапов, перефраз, пересказ
 * вместо цитаты.
 */
import { describe, expect, it } from "vitest"

// Модуль стенда намеренно без деклараций типов (.mjs) — типы даёт tsconfig allowJs.
import { EVIDENCE_MIN, OVERLAP_LIMIT, R_TASKS, TOOL_LOG, extractJsonWithKeys, normWs, wordOverlap } from "../scripts/bench-r-tasks.mjs"

const gate = (lang: "ru" | "en", id: string) => {
  const t = R_TASKS[lang].find((x: { id: string }) => x.id === id)
  if (!t) throw new Error(`нет задачи ${lang}/${id}`)
  return t.check as (s: string) => boolean
}

describe("извлечение JSON из прозы отчёта", () => {
  it("находит объект в код-блоке среди текста", () => {
    const hit = extractJsonWithKeys('Отчёт готов:\n```json\n{"steps": []}\n```\nконец', ["steps"])
    expect(hit).not.toBeNull()
    expect(hit?.obj.steps).toEqual([])
  })
  it("пропускает объект без нужных ключей и берёт следующий", () => {
    const hit = extractJsonWithKeys('{"sum": 42} а вот и он {"answer": "x", "evidence": "y"}', ["answer", "evidence"])
    expect(hit?.obj.answer).toBe("x")
  })
  it("не ломается на фигурных скобках внутри строк", () => {
    const hit = extractJsonWithKeys('{"answer": "скобка } внутри", "evidence": "e"}', ["answer", "evidence"])
    expect(hit?.obj.answer).toContain("}")
  })
  it("возвращает null, когда JSON нет", () => {
    expect(extractJsonWithKeys("просто проза без объектов", ["steps"])).toBeNull()
  })
})

describe("R1 — мини-баг: порядок этапов и ссылочность fix", () => {
  const ok = '{"assumption": "цикл захватывает индекс за границей массива", "fix": "на строке 3 заменить <= на <"}'
  it("зачёт: гипотеза до fix, fix ссылается на строку и символ", () => {
    expect(gate("ru", "r1")(`В отчёте: ${ok}`)).toBe(true)
  })
  it("провал: fix без ссылки на строку/символ («поправьте цикл»)", () => {
    expect(gate("ru", "r1")('{"assumption": "ошибка в границе цикла где-то", "fix": "нужно поправить цикл аккуратно"}')).toBe(false)
  })
  it("провал: fix заполнен ДО assumption (этапы переставлены)", () => {
    expect(gate("ru", "r1")('{"fix": "на строке 3 заменить <= на <", "assumption": "выход за границу массива"}')).toBe(false)
  })
  it("провал: assumption пустой", () => {
    expect(gate("en", "r1")('{"assumption": "", "fix": "change <= to < on line 3"}')).toBe(false)
  })
})

describe("R2 — план: длина, нумерация, done_when", () => {
  const step = (n: number) => ({ n, step: `шаг номер ${n} по переносу`, done_when: `критерий готовности ${n}` })
  it("зачёт: три шага, нумерация 1..3, критерии заполнены", () => {
    expect(gate("ru", "r2")(JSON.stringify({ steps: [step(1), step(2), step(3)] }))).toBe(true)
  })
  it("провал: два шага", () => {
    expect(gate("ru", "r2")(JSON.stringify({ steps: [step(1), step(2)] }))).toBe(false)
  })
  it("провал: пропуск в нумерации (1, 2, 4)", () => {
    expect(gate("ru", "r2")(JSON.stringify({ steps: [step(1), step(2), step(4)] }))).toBe(false)
  })
  it("провал: у шага пустой done_when", () => {
    const bad = [step(1), step(2), { n: 3, step: "третий шаг переноса", done_when: " " }]
    expect(gate("en", "r2")(JSON.stringify({ steps: bad }))).toBe(false)
  })
})

describe("R3 — варианты: не перефраз, у каждого risk", () => {
  it("зачёт: два разных по сути варианта с рисками", () => {
    const body = JSON.stringify({
      options: [
        { option: "ограничение частоты запросов токен-бакетом на шлюзе", risk: "легитимные всплески трафика получают отказ" },
        { option: "кэширование ответов через CDN перед бэкендом", risk: "устаревшие данные до истечения кэша" },
      ],
    })
    expect(gate("ru", "r3")(body)).toBe(true)
  })
  it("провал: варианты — перефраз одного и того же", () => {
    const body = JSON.stringify({
      options: [
        { option: "ограничение частоты запросов на шлюзе", risk: "отказ легитимным" },
        { option: "ограничение частоты запросов на сервере", risk: "отказ легитимным" },
      ],
    })
    expect(gate("ru", "r3")(body)).toBe(false)
  })
  it("провал: у варианта нет risk", () => {
    const body = JSON.stringify({
      options: [
        { option: "rate limiting with a token bucket", risk: "bursts get rejected" },
        { option: "response caching at the CDN edge", risk: "" },
      ],
    })
    expect(gate("en", "r3")(body)).toBe(false)
  })
  it("перефраз-подмножество ловится метрикой пересечения", () => {
    expect(wordOverlap("кэшировать ответы", "кэшировать ответы на стороне сервера")).toBeGreaterThanOrEqual(OVERLAP_LIMIT)
  })
})

describe("R4 — доказательство: точная цитата лога, не пересказ", () => {
  it("зачёт: evidence — точный фрагмент лога", () => {
    const body = JSON.stringify({ answer: "запрос к stripe превысил таймаут", evidence: "reason=ETIMEDOUT upstream=api.stripe.com" })
    expect(gate("ru", "r4")(body)).toBe(true)
  })
  it("зачёт: цитата в кавычках и с переносом строки внутри", () => {
    const body = '{"answer": "upstream timed out", "evidence": "«status=retry attempt=2 reason=ETIMEDOUT»"}'
    expect(gate("en", "r4")(body)).toBe(true)
  })
  it("провал: пересказ вместо цитаты", () => {
    const body = JSON.stringify({ answer: "таймаут", evidence: "в логе сказано, что запрос к страйпу отвалился по таймауту" })
    expect(gate("ru", "r4")(body)).toBe(false)
  })
  it("провал: цитата короче минимума — совпадение ни о чём", () => {
    const body = JSON.stringify({ answer: "таймаут запроса к stripe", evidence: "worker=w3" })
    expect(String("worker=w3").length).toBeLessThan(EVIDENCE_MIN)
    expect(gate("ru", "r4")(body)).toBe(false)
  })
  it("нормализация пробелов не превращает пересказ в цитату", () => {
    expect(normWs("reason = ETIMEDOUT")).not.toBe("reason=ETIMEDOUT")
    expect(normWs(TOOL_LOG)).toContain("reason=ETIMEDOUT")
  })
})

describe("состав набора", () => {
  it("4 задачи на каждом языке, id r1..r4, у всех есть want", () => {
    for (const lang of ["ru", "en"] as const) {
      expect(R_TASKS[lang].map((t: { id: string }) => t.id)).toEqual(["r1", "r2", "r3", "r4"])
      for (const t of R_TASKS[lang]) expect(String(t.want).length).toBeGreaterThan(0)
    }
  })
})
