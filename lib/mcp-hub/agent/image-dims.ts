/**
 * Определение размеров картинки по заголовку файла — без внешних зависимостей.
 *
 * Нужно для оценки vision-токенов на сервере: провайдеры тарифицируют картинки
 * по ПИКСЕЛЯМ (формула Anthropic w×h/750 с даунскейлом до 1568px по длинной
 * стороне), а не по байтам, поэтому из bytes оценку не получить. Поддержаны
 * форматы, которые реально проходят через uploads: JPEG, PNG, GIF, WebP.
 */

export interface ImageDims {
  w: number
  h: number
}

/** Размеры из base64-содержимого (как хранит vision-канал сообщений). */
export function imageDimsFromBase64(data: string): ImageDims | null {
  // Заголовков всех форматов хватает в первых килобайтах; JPEG с большим
  // EXIF может унести SOF-маркер дальше, поэтому берём с запасом.
  const head = Buffer.from(data.slice(0, 262144), "base64")
  return imageDims(head)
}

/** Размеры из бинарного буфера. null — формат не распознан. */
function imageDims(buf: Buffer): ImageDims | null {
  if (buf.length < 12) return null
  // PNG: сигнатура 89 50 4E 47, IHDR начинается с 16-го байта.
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    if (buf.length < 24) return null
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
  }
  // GIF: "GIF8", размеры little-endian в байтах 6-9.
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) }
  }
  // WebP: "RIFF....WEBP", дальше VP8/VP8L/VP8X с разной раскладкой.
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf.length >= 30) {
    const fourcc = buf.toString("ascii", 12, 16)
    if (fourcc === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) }
    if (fourcc === "VP8L") {
      const b = buf.readUInt32LE(21)
      return { w: 1 + (b & 0x3fff), h: 1 + ((b >> 14) & 0x3fff) }
    }
    if (fourcc === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff }
    return null
  }
  // JPEG: скан сегментов до SOFn (C0–CF кроме C4/C8/CC), в нём высота/ширина.
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off++
        continue
      }
      const marker = buf[off + 1]
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { w: buf.readUInt16BE(off + 7), h: buf.readUInt16BE(off + 5) }
      }
      // Пропуск сегмента: длина лежит сразу за маркером (включает саму себя).
      off += 2 + buf.readUInt16BE(off + 2)
    }
  }
  return null
}

/**
 * Оценка vision-токенов по формуле Anthropic (w×h)/750 с провайдерским
 * даунскейлом до 1568px по длинной стороне и потолком ~1600 ток./картинку.
 * Та же формула, что в клиентской подсказке миниатюр (image-attachment.tsx) —
 * цифры в подсказке и в счётчике контекста обязаны совпадать.
 * Фолбэк для нераспознанного формата — потолок: завышенная оценка безопаснее
 * заниженной (ротация не отдаст эндпоинт, куда запрос не влезет).
 */
export function visionTokensFor(dims: ImageDims | null): number {
  if (!dims || !dims.w || !dims.h) return 1600
  const scale = Math.min(1, 1568 / Math.max(dims.w, dims.h))
  return Math.min(1600, Math.ceil((dims.w * scale * dims.h * scale) / 750))
}
