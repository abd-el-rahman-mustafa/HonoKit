import fontkit from '@pdf-lib/fontkit'
import { existsSync, readFileSync } from 'node:fs'
import { PDFDocument } from 'pdf-lib'
import { expect, it } from 'vitest'
import { free, openPdf } from '@engine/mupdf'
import { findOnPage } from '@engine/rowreadings'
import { extractLines } from '@engine/text'

/** Find reads a number the file holds in pieces, as Search & Redact does (docs/decisions.md §163). Invented data only. */

const ARIAL = 'C:/Windows/Fonts/arial.ttf'

async function rows(lines: string[][]): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const font = await pdf.embedFont(readFileSync(ARIAL), { subset: false })
  const page = pdf.addPage([500, 400])
  lines.forEach((pieces, i) => {
    let x = 470
    for (const w of pieces) {
      x -= font.widthOfTextAtSize(w, 14)
      page.drawText(w, { x, y: 350 - i * 30, size: 14, font })
    }
  })
  return new Uint8Array(await pdf.save())
}

it.runIf(existsSync(ARIAL))('finds it once, whole, and leaves words as they were', async () => {
  const doc = openPdf(await rows([['هوية', ' ', '1', '-', '1234567', '-', '1990', '-', '784'], ['هاتف', ' ', '1234567', '-', '04'], ['report', ' ', '55', ' ', 'annual']]))
  try {
    const lines = extractLines(doc, 0)
    const hits = (query: string): number => findOnPage(lines, query, 0).length
    expect(hits('784-1990-1234567-1')).toBe(1)
    expect(hits('04-1234567')).toBe(1)
    // Twice on the page, each counted once though it can be read several ways.
    expect(hits('1234567')).toBe(2)
    expect(hits('هاتف')).toBe(1)
    expect(hits('784-1990-1234567-2')).toBe(0)
    // Down the page, whatever found them.
    const tops = findOnPage(lines, '1234567', 0).map((h) => h.boxes[0]![1])
    expect(tops).toEqual([...tops].sort((a, b) => a - b))
    expect(findOnPage(lines, '1234567', 0, 1)).toHaveLength(1)
  } finally {
    free(doc)
  }
})
