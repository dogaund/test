/**
 * Приём вложений чата: распознавание типа по байтам, декодирование текста
 * (UTF-8/windows-1251), отказ на бинаре, усечение и санитизация метаданных,
 * пришедших от клиента.
 *
 * PDF проверяется на минимальных документах, которые собираются здесь же
 * (tests/helpers/make-pdf): и ветка с текстовым слоем, и ветка скана, которая
 * рендерит страницы в картинки через нативный canvas.
 */

import { describe, it, expect } from "vitest"
import fs from "node:fs"
import path from "node:path"
import {
  clampText,
  decodeText,
  MAX_TEXT_CHARS,
  mimeForDownload,
  sanitizeAttachments,
  saveAttachment,
  sniff,
} from "@/lib/mcp-hub/agent/attachments"
import { makeScanPdf, makeTextPdf } from "./helpers/make-pdf"
import { normalizeAttachments } from "@/lib/mcp-hub/agent/attachments-shared"
import { uploadsDir } from "@/lib/mcp-hub/agent/store"
import { createTestChat } from "./helpers/session-project"

/** Чат в свежем проекте: вложения складываются в его каталог uploads. */
function setup() {
  return createTestChat({ prefix: "agent-att-" }).chat
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

describe("sniff — тип по магическим байтам", () => {
  it("узнаёт картинки независимо от расширения", () => {
    expect(sniff(PNG)).toEqual({ kind: "image", mime: "image/png", ext: ".png" })
    expect(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toMatchObject({ mime: "image/jpeg" })
    expect(sniff(Buffer.from("GIF89a"))).toMatchObject({ mime: "image/gif" })
    expect(sniff(Buffer.from("%PDF-1.7\n"))).toEqual({ kind: "pdf" })
  })

  it("не принимает за WEBP любой RIFF-контейнер (wav/avi)", () => {
    const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")])
    expect(sniff(wav).kind).toBe("unknown")
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")])
    expect(sniff(webp)).toMatchObject({ mime: "image/webp" })
  })
})

describe("decodeText — кодировки", () => {
  it("читает UTF-8 как есть, без пометки о конвертации", () => {
    const res = decodeText(Buffer.from("привет мир", "utf8"))
    expect(res).toEqual({ text: "привет мир" })
  })

  it("конвертирует windows-1251 и помечает это", () => {
    // «Привет» в cp1251: невалидная последовательность для UTF-8, поэтому
    // строгий декодер отвергает её и включается фолбэк.
    const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])
    expect(decodeText(cp1251)).toEqual({ text: "Привет", origin: "cp1251" })
  })

  it("отклоняет бинарь, а не превращает его в кракозябры", () => {
    // Без проверки cp1251-декодер «успешно» декодирует любой байт, и мусор
    // уехал бы в промпт. NUL и плотность управляющих символов выдают бинарь.
    expect(decodeText(Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]))).toBeNull()
    expect(decodeText(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05]))).toBeNull()
  })
})

describe("clampText", () => {
  it("не трогает короткий текст", () => {
    expect(clampText("abc", 10)).toBe("abc")
  })

  it("обрезает с явной пометкой — молча терять хвост нельзя", () => {
    const out = clampText("a".repeat(50), 10)
    expect(out.startsWith("a".repeat(10))).toBe(true)
    expect(out).toContain("файл обрезан")
    expect(out).toContain("10 из 50")
  })
})

describe("saveAttachment", () => {
  it("картинку сохраняет как image с MIME из байтов, а не из имени", async () => {
    const chat = setup()
    // Имя обманывает: содержимое — PNG. Верить надо байтам.
    const [a] = await saveAttachment(chat.id, "снимок.txt", PNG)
    expect(a).toMatchObject({ kind: "image", mime: "image/png", displayName: "снимок.txt" })
    expect(fs.existsSync(path.join(uploadsDir(chat.id), a.name))).toBe(true)
    expect(a.name.endsWith(".png")).toBe(true)
  })

  it("текстовый файл сохраняет как text, сохраняя знакомое расширение", async () => {
    const chat = setup()
    const [a] = await saveAttachment(chat.id, "app.js", Buffer.from("export const a = 1\n", "utf8"))
    expect(a).toMatchObject({ kind: "text", displayName: "app.js" })
    expect(a.mime).toContain("javascript")
    expect(a.name.endsWith(".js")).toBe(true)
  })

  it("cp1251-файл конвертирует в utf-8 и помечает origin", async () => {
    const chat = setup()
    const [a] = await saveAttachment(chat.id, "readme.txt", Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]))
    expect(a.origin).toBe("cp1251")
    // На диске уже UTF-8: движок читает файл как utf8 без повторной конвертации.
    expect(fs.readFileSync(path.join(uploadsDir(chat.id), a.name), "utf8")).toBe("Привет")
  })

  it("два файла с одним именем не затирают друг друга", async () => {
    const chat = setup()
    const [a] = await saveAttachment(chat.id, "screenshot.png", PNG)
    const [b] = await saveAttachment(chat.id, "screenshot.png", PNG)
    expect(a.name).not.toBe(b.name)
  })

  it("отклоняет нераспознанный бинарь с внятной причиной", async () => {
    const chat = setup()
    const gzip = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03])
    await expect(saveAttachment(chat.id, "archive.gz", gzip)).rejects.toThrow(/не распознан/)
  })

  it("отклоняет пустой файл", async () => {
    const chat = setup()
    await expect(saveAttachment(chat.id, "empty.txt", Buffer.alloc(0))).rejects.toThrow(/пустой/)
  })

  it("обрезает слишком длинный текст при сохранении", async () => {
    const chat = setup()
    const [a] = await saveAttachment(chat.id, "big.txt", Buffer.from("x".repeat(MAX_TEXT_CHARS + 5_000), "utf8"))
    const onDisk = fs.readFileSync(path.join(uploadsDir(chat.id), a.name), "utf8")
    expect(onDisk).toContain("файл обрезан")
    expect(onDisk.length).toBeLessThan(MAX_TEXT_CHARS + 500)
  })
})

describe("saveAttachment — PDF", () => {
  it("PDF с текстовым слоем превращается в текстовое вложение", async () => {
    const chat = setup()
    const [a] = await saveAttachment(chat.id, "договор.pdf", makeTextPdf("Soglashenie o postavke tovara, punkt pervyy"))

    // Ключевое: kind === "text", а значит vision-модель для такого PDF не нужна.
    expect(a.kind).toBe("text")
    expect(a.origin).toBe("pdf-text")
    expect(a.displayName).toBe("договор.pdf")
    expect(a.pages).toBe(1)
    const onDisk = fs.readFileSync(path.join(uploadsDir(chat.id), a.name), "utf8")
    expect(onDisk).toContain("Soglashenie o postavke")
  })

  it("PDF-скан без текстового слоя рендерится в картинки по странице", async () => {
    const chat = setup()
    const out = await saveAttachment(chat.id, "скан.pdf", makeScanPdf(2))

    expect(out).toHaveLength(2)
    for (const a of out) {
      expect(a.kind).toBe("image")
      expect(a.origin).toBe("pdf-page")
      expect(a.mime).toBe("image/png")
      // Файл на диске должен быть настоящим PNG, иначе модель его не прочитает.
      const bytes = fs.readFileSync(path.join(uploadsDir(chat.id), a.name))
      expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a")
    }
    expect(out[0].page).toBe(1)
    expect(out[1].page).toBe(2)
    expect(out[0].displayName).toContain("стр. 1")
  })

  it("у длинного скана рендерится ограниченное число страниц с пометкой", async () => {
    const chat = setup()
    const out = await saveAttachment(chat.id, "толстый.pdf", makeScanPdf(10 + 3))

    expect(out).toHaveLength(10)
    // Пользователь и модель должны знать, что документ показан не целиком.
    expect(out.at(-1)!.truncatedNote).toContain(`из ${10 + 3} страниц`)
    expect(out[0].pages).toBe(10 + 3)
  })

  it("битый PDF отклоняется с внятной причиной", async () => {
    const chat = setup()
    const broken = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from("мусор вместо структуры")])
    await expect(saveAttachment(chat.id, "битый.pdf", broken)).rejects.toThrow(/PDF/)
  })
})

describe("sanitizeAttachments — метаданные от клиента", () => {
  it("отбрасывает записи о файлах, которых нет в каталоге чата", () => {
    const chat = setup()
    const out = sanitizeAttachments(chat.id, [{ name: "нет-такого.png", kind: "image" }])
    expect(out).toEqual([])
  })

  it("не даёт прочитать файл за пределами каталога чата", async () => {
    const chat = setup()
    const other = setup()
    const [victim] = await saveAttachment(other.id, "secret.txt", Buffer.from("тайна", "utf8"))
    // Обход каталога: имя нормализуется до basename, и файл чужого чата
    // в каталоге ЭТОГО чата не найдётся.
    const out = sanitizeAttachments(chat.id, [{ name: `../${other.id}/${victim.name}`, kind: "text" }])
    expect(out).toEqual([])
  })

  it("приводит поля к допустимым значениям", async () => {
    const chat = setup()
    const [saved] = await saveAttachment(chat.id, "a.txt", Buffer.from("текст", "utf8"))
    const out = sanitizeAttachments(chat.id, [
      { name: saved.name, kind: "странный-kind", bytes: -5, origin: "поддельный", displayName: "  " },
    ])
    expect(out).toHaveLength(1)
    // Неизвестный kind — в "image" по умолчанию, но выдуманный origin отбрасывается.
    expect(out[0].bytes).toBe(0)
    expect(out[0].origin).toBeUndefined()
    expect(out[0].displayName).toBe(saved.name)
  })

  it("ограничивает количество вложений в одном сообщении", async () => {
    const chat = setup()
    const [saved] = await saveAttachment(chat.id, "a.txt", Buffer.from("текст", "utf8"))
    const many = Array.from({ length: 50 }, () => ({ name: saved.name, kind: "text" }))
    expect(sanitizeAttachments(chat.id, many).length).toBeLessThanOrEqual(20)
  })

  it("игнорирует мусор вместо массива", () => {
    const chat = setup()
    expect(sanitizeAttachments(chat.id, "не массив")).toEqual([])
    expect(sanitizeAttachments(chat.id, [null, 42, "строка"])).toEqual([])
  })
})

describe("normalizeAttachments — совместимость со старыми чатами", () => {
  it("поднимает старое поле images до вложений", () => {
    const out = normalizeAttachments({ images: ["1-abc.png", "2-def.jpg"] })
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ kind: "image", mime: "image/png", displayName: "1-abc.png" })
    expect(out[1]).toMatchObject({ mime: "image/jpeg" })
  })

  it("новое поле имеет приоритет, старое не дублируется", () => {
    const att = [{ name: "a.txt", displayName: "a.txt", kind: "text" as const, mime: "text/plain", bytes: 3 }]
    expect(normalizeAttachments({ images: ["old.png"], attachments: att })).toEqual(att)
  })

  it("без вложений возвращает пустой массив", () => {
    expect(normalizeAttachments({})).toEqual([])
  })
})

describe("mimeForDownload", () => {
  it("текстовые файлы отдаёт с charset, неизвестные — как поток байт", () => {
    expect(mimeForDownload("a.html")).toContain("text/html")
    expect(mimeForDownload("a.png")).toBe("image/png")
    expect(mimeForDownload("a.bin")).toBe("application/octet-stream")
  })
})
