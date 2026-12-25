import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import { replaceText } from '@engine/edit'
import { free, openPdf } from '@engine/mupdf'
import { styledLines, type StyledLine } from '@engine/paragraphs'

/**
 * Bold and italic in a font the PDF carries in one face only: the face asked for is drawn, in a
 * similar font when the paragraph's own has none (docs/decisions.md §152).
 */

const assets = join(__dirname, '../src/renderer/src/assets')
const REGULAR = join(assets, 'IBMPlexSansArabic-Regular.ttf')
const BOLD = join(assets, 'IBMPlexSansArabic-Bold.ttf')
const TEXT = 'The board approved the plan'

/** One line in the first font; the others only stand further down the page. */
async function page(text: string, ...files: string[]): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const sheet = pdf.addPage([400, 300])
  for (const [i, file] of files.entries()) {
    const font = await pdf.embedFont(readFileSync(file), { subset: false })
    sheet.drawText(i === 0 ? text : 'Another line', { x: 40, y: 220 - i * 100, size: 14, font })
  }
  return pdf.save()
}

function lines(bytes: Uint8Array): StyledLine[] {
  const doc = openPdf(bytes)
  try {
    return styledLines(doc, 0)
  } finally {
    free(doc)
  }
}

const first = (bytes: Uint8Array): StyledLine => lines(bytes)[0]!

describe('a face the PDF does not carry', () => {
  for (const [name, style] of [
    ['bold', { bold: true }],
    ['italic', { italic: true }],
    ['bold italic', { bold: true, italic: true }]
  ] as const) {
    it(`${name} is drawn, and the similar font is reported`, async () => {
      const src = await page(TEXT, REGULAR)
      const r = await replaceText(src, 0, first(src).box, TEXT, undefined, { style })
      const run = first(r.bytes).runs[0]!
      expect(first(r.bytes).text).toBe(TEXT)
      expect({ bold: run.bold, italic: run.italic }).toEqual(Object.assign({ bold: false, italic: false }, style))
      expect(r.font?.kept).toBe('similar')
    })
  }

  it('one word made bold is bold, the words beside it keep the font', async () => {
    const src = await page(TEXT, REGULAR)
    const r = await replaceText(src, 0, first(src).box, TEXT, undefined, { spans: [{ start: 4, end: 9, style: { bold: true } }] })
    const runs = first(r.bytes).runs
    expect(first(r.bytes).text).toBe(TEXT)
    expect(runs.filter((x) => x.bold).map((x) => x.text.trim())).toEqual(['board'])
    expect(runs.filter((x) => !x.bold).every((x) => x.font.includes('IBMPlexSansArabic'))).toBe(true)
  })

  it('bold text made regular is regular', async () => {
    const src = await page(TEXT, BOLD)
    const r = await replaceText(src, 0, first(src).box, TEXT, undefined, { style: { bold: false } })
    expect(first(r.bytes).runs[0]!.bold).toBe(false)
  })

  it('the bold face the page carries is still used', async () => {
    const src = await page(TEXT, REGULAR, BOLD)
    const r = await replaceText(src, 0, first(src).box, TEXT, undefined, { style: { bold: true } })
    expect(first(r.bytes).runs[0]!.font).toContain('IBMPlexSansArabic-Bold')
    expect(r.font?.kept).toBe('embedded')
  })

  it('Arabic asked for in italic keeps its font: no similar font has an Arabic italic', async () => {
    const src = await page('مرحبا بالعالم', REGULAR)
    const r = await replaceText(src, 0, first(src).box, 'مرحبا بالعالم', undefined, { style: { italic: true, direction: 'rtl' } })
    expect(r.font?.kept).toBe('embedded')
  })
})
