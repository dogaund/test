/**
 * Сборка минимального валидного PDF для тестов вложений.
 *
 * Своя сборка, а не бинарный фикстур в репозитории: PDF нужен ровно двух видов —
 * с текстовым слоем и без него (имитация скана), и оба должны быть читаемыми
 * глазами в диффе, если тест однажды сломается.
 */

/** PDF с текстовым слоем: extractText обязан вернуть эту строку. */
export function makeTextPdf(text = "Privet iz PDF dokumenta, testovyy tekst dlya proverki"): Buffer {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    null, // поток с текстом подставляется ниже
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
  ]
  const stream = `BT /F1 14 Tf 20 100 Td (${text}) Tj ET`
  objects[3] = `<</Length ${stream.length}>>stream\n${stream}\nendstream`
  return assemble(objects as string[])
}

/**
 * PDF без текстового слоя — имитация скана: страница есть, Contents пустой.
 * Достаточно, чтобы сработала ветка «текста нет → рендерим страницы».
 */
export function makeScanPdf(pages = 2): Buffer {
  const kids = Array.from({ length: pages }, (_, i) => `${3 + i} 0 R`).join(" ")
  const objects: string[] = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Kids[${kids}]/Count ${pages}>>`,
  ]
  for (let i = 0; i < pages; i++) {
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents ${3 + pages + i} 0 R/Resources<<>>>>`)
  }
  for (let i = 0; i < pages; i++) objects.push("<</Length 0>>stream\n\nendstream")
  return assemble(objects)
}

/** Склейка объектов с корректной таблицей xref: без неё pdfjs ругается на битый файл. */
function assemble(objects: string[]): Buffer {
  let body = "%PDF-1.4\n"
  const offsets: number[] = []
  objects.forEach((obj, i) => {
    offsets.push(body.length)
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`
  })
  const xrefStart = body.length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) xref += `${String(off).padStart(10, "0")} 00000 n \n`
  const trailer = `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`
  return Buffer.from(body + xref + trailer, "latin1")
}
