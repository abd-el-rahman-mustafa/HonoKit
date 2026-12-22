import { existsSync, readFileSync } from 'node:fs'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import { free, openPdf } from '@engine/mupdf'
import { findToRedact, type RedactPattern } from '@engine/redact'
import { extractLines, extractText, foldString, matchUnits, searchLines } from '@engine/text'
import { applyOperation } from '@ops/index'
import { makeImagePdf } from './fixtures'

/** Redact finds at least what Find finds, and says what it did not look into. Synthetic files only. */

const ARIAL = 'C:/Windows/Fonts/arial.ttf'
const arabic = existsSync(ARIAL)
const chr = (...codes: number[]): string => String.fromCodePoint(...codes)

/** Pages of lines 16 pt apart (one paragraph), or `gap` apart. */
async function pdfWith(pages: string[][], options: { arabic?: boolean; gap?: number } = {}): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const font = options.arabic ? await pdf.embedFont(readFileSync(ARIAL), { subset: false }) : await pdf.embedFont(StandardFonts.Helvetica)
  for (const lines of pages) {
    const page = pdf.addPage([500, 400])
    lines.forEach((l, i) => page.drawText(l, { x: options.arabic ? 470 - font.widthOfTextAtSize(l, 14) : 30, y: 350 - i * (options.gap ?? 17), size: 14, font }))
  }
  return new Uint8Array(await pdf.save())
}

/** One line of Helvetica whose given letters read as other characters (a ToUnicode map). */
async function pdfReading(text: string, reads: Record<string, number>): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const hex = (n: number, digits: number): string => n.toString(16).padStart(digits, '0')
  const codes = Array.from({ length: 95 }, (_, i) => i + 32).map((c) => `<${hex(c, 2)}> <${hex(reads[String.fromCharCode(c)] ?? c, 4)}>`)
  const cmap = `/CIDInit /ProcSet findresource begin begincmap /CMapName /T def /CMapType 2 def 1 begincodespacerange <00> <ff> endcodespacerange ${codes.length} beginbfchar ${codes.join(' ')} endbfchar endcmap end`
  const font = pdf.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding', ToUnicode: pdf.context.register(pdf.context.stream(cmap)) })
  const page = pdf.addPage([500, 400])
  page.node.set(PDFName.of('Resources'), pdf.context.obj({ Font: { F1: pdf.context.register(font) } }))
  page.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.stream(`BT /F1 14 Tf 30 300 Td (${text}) Tj ET`)))
  return new Uint8Array(await pdf.save())
}

function find(bytes: Uint8Array, words: string[], wholeWords = false, patterns: RedactPattern[] = []): ReturnType<typeof findToRedact> {
  const doc = openPdf(bytes)
  try {
    return findToRedact(doc, { words, patterns, wholeWords })
  } finally {
    free(doc)
  }
}

function findCount(bytes: Uint8Array, word: string): number {
  const doc = openPdf(bytes)
  try {
    return searchLines(extractLines(doc, 0), word, 0).length
  } finally {
    free(doc)
  }
}

describe('Redact finds what Find finds', () => {
  it.skipIf(!arabic)('whatever alef, hamza or yeh is typed', async () => {
    const bytes = await pdfWith([['اجتمع أحمد في إدارة مصطفى', 'آمال على القائمة']], { arabic: true })
    for (const [word, text] of [
      ['احمد', 'أحمد'],
      ['إحمد', 'أحمد'],
      ['اداره'.replace('ه', 'ة'), 'إدارة'],
      ['مصطفي', 'مصطفى'],
      ['امال', 'آمال'],
      ['علي', 'على']
    ] as const) {
      const r = find(bytes, [word])
      expect(r.hits.map((h) => h.text)).toEqual([text])
      expect(find(bytes, [word], true).hits).toHaveLength(1)
      expect(r.hits).toHaveLength(findCount(bytes, word))
    }
  })

  it('a presentation form folds as the letters it stands for', () => {
    // Lam-alef with hamza (U+FEF7), isolated alef with hamza (U+FE83), alef maksura (U+FEEF).
    expect(foldString(chr(0xfef7))).toBe(foldString('لا'))
    expect(foldString(chr(0xfe83))).toBe(foldString('ا'))
    expect(foldString(chr(0xfeef))).toBe(foldString('ي'))
    expect(matchUnits([chr(0xfe83), chr(0xfea3), chr(0xfee4), chr(0xfeaa)], 'أحمد')).toEqual([[0, 3]])
  })

  it('a name with a zero-width or direction mark inside it', async () => {
    // Letters x, y and z of this font read as marks that show nothing.
    const bytes = await pdfReading('Said by Ahxmed, Sayra and Oma^z', { x: 0x200d, y: 0x200e, z: 0x2060, '^': 0x72 })
    expect(find(bytes, ['Ahmed', 'Sara', 'Omar'], true).hits).toHaveLength(3)
  })

  it('a name the file stores in presentation forms', async () => {
    // Drawn right to left, so the last letter comes first in the file.
    const bytes = await pdfReading('dcba', { a: 0xfe83, b: 0xfea3, c: 0xfee4, d: 0xfeaa })
    for (const word of ['أحمد', 'احمد']) expect(find(bytes, [word]).hits).toHaveLength(1)
  })

  it('a phrase wrapped onto the next line, with a box on each line', async () => {
    const bytes = await pdfWith([['It was signed by the Secret', 'Committee in the morning']])
    for (const whole of [true, false]) {
      const { hits } = find(bytes, ['secret committee'], whole)
      expect(hits).toHaveLength(1)
      expect(hits[0]!.text).toBe('Secret Committee')
      expect(hits[0]!.context).toContain('signed by the Secret Committee in the morning')
      const [a, b] = hits[0]!.boxes
      expect(hits[0]!.boxes).toHaveLength(2)
      // The end of the first line, then the start of the second, each within its own line.
      expect(a![0]).toBeGreaterThan(120)
      expect(b![0]).toBeCloseTo(30, 0)
      expect(a![1]).toBeLessThan(b![1])
      expect(a![3] - a![1]).toBeLessThan(25)
    }
  })

  it('a wrapped phrase is gone from both lines once applied, and nothing beside it', async () => {
    const src = await pdfWith([['It was signed by the Secret', 'Committee in the morning']], { gap: 22 })
    const { hits } = find(src, ['secret committee'])
    const marked = await applyOperation(src, { op: 'redactMark', marks: hits.flatMap((h) => h.boxes.map((box) => ({ page: h.page, box }))) })
    const done = await applyOperation(marked.bytes, { op: 'redactApply' })
    const doc = openPdf(done.bytes)
    try {
      const text = extractText(doc, 0)
      expect(text).not.toMatch(/Secret|Committee/)
      expect(text).toContain('It was signed by the')
      expect(text).toContain('in the morning')
    } finally {
      free(doc)
    }
  })

  it('leaves no part of a repeated phrase over a line break unmarked', async () => {
    const { hits } = find(await pdfWith([['He met Ali Omar', 'Ali Omar Ali here']]), ['Ali Omar Ali'])
    expect(hits.map((h) => h.text)).toEqual(['Ali Omar Ali Omar Ali'])
  })

  it.skipIf(!arabic)('any digits, typed or on the page', async () => {
    const pdf = await PDFDocument.create()
    pdf.registerFontkit(fontkit)
    const font = await pdf.embedFont(readFileSync(ARIAL), { subset: false })
    const page = pdf.addPage([500, 400])
    // Digit by digit, so the page shows the number as it is read.
    ;[...'٢٠٢٦'].forEach((c, i) => page.drawText(c, { x: 400 + i * 8, y: 350, size: 14, font }))
    page.drawText('ملف', { x: 440, y: 350, size: 14, font })
    page.drawText('File 2027', { x: 400, y: 310, size: 14, font })
    const bytes = new Uint8Array(await pdf.save())
    expect(find(bytes, ['2026'], true).hits).toHaveLength(1)
    expect(find(bytes, ['٢٠٢٧'], true).hits).toHaveLength(1)
  })

  it('searches a word typed in two spellings once', async () => {
    expect(find(await pdfWith([['Contact Sara today']]), ['sara', 'SARA']).hits).toHaveLength(1)
  })

  it('patterns still stay inside a line', async () => {
    const r = find(await pdfWith([['Call 050 123', '4567 today, or 050 765 4321']]), [], true, ['phone'])
    expect(r.hits.map((h) => h.text)).toEqual(['050 765 4321'])
  })
})

describe('Whole words: matches inside longer words are counted', () => {
  it.skipIf(!arabic)('an Arabic name with a joined "and"', async () => {
    const bytes = await pdfWith([['حضر أحمد وأحمد ثم لأحمد']], { arabic: true })
    const r = find(bytes, ['احمد'], true)
    expect(r.hits.map((h) => h.text)).toEqual(['أحمد'])
    expect(r.inside).toBe(2)
    // Off: all of them are found, and none is left to mention.
    const all = find(bytes, ['احمد'])
    expect(all.hits).toHaveLength(3)
    expect(all.inside).toBe(0)
  })

  it('also when no whole word matches', async () => {
    const r = find(await pdfWith([['The Secretary and secrets']]), ['secret'], true)
    expect(r.hits).toHaveLength(0)
    expect(r.inside).toBe(2)
    expect(r.noText).toBe(0)
  })
})

describe('Nothing found in pages without text', () => {
  it('counts scans, and not a page with text or an empty one', async () => {
    const pdf = await PDFDocument.create()
    const scan = await PDFDocument.load(await makeImagePdf(200))
    const text = await PDFDocument.load(await pdfWith([['A page with enough text of its own to be searched as it is']]))
    for (const from of [scan, scan, text]) pdf.addPage((await pdf.copyPages(from, [0]))[0]!)
    pdf.addPage([500, 400])
    const bytes = new Uint8Array(await pdf.save())
    expect(find(bytes, ['absent']).noText).toBe(2)
    // Something found: the results speak for themselves.
    expect(find(bytes, ['searched']).noText).toBe(0)
  })
})
