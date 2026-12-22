import { existsSync, readFileSync } from 'node:fs'
import fontkit from '@pdf-lib/fontkit'
import { degrees, PDFDocument, PDFName, StandardFonts } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import { free, openPdf } from '@engine/mupdf'
import { findToRedact, redactionMarks } from '@engine/redact'
import type { Letter } from '@engine/letters'
import { partlyMarked } from '@engine/redacttext'
import { extractLines, extractText } from '@engine/text'
import { applyOperation } from '@ops/index'
import { makeNoiseJpeg } from './fixtures'

/**
 * Applying a mark takes what the mark covers and leaves the lines above and below: MuPDF goes by
 * the font's box, which on closely set lines lies over the neighbours. Synthetic files only.
 */

type Box = [number, number, number, number]
const ARIAL = 'C:/Windows/Fonts/arial.ttf'
const arabic = existsSync(ARIAL)

async function pdfWith(lines: string[], gap: number, options: { arabic?: boolean; rotate?: number; picture?: boolean } = {}): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const font = options.arabic ? await pdf.embedFont(readFileSync(ARIAL), { subset: false }) : await pdf.embedFont(StandardFonts.Helvetica)
  const page = pdf.addPage([500, 400])
  if (options.rotate) page.setRotation(degrees(options.rotate))
  if (options.picture) page.drawImage(await pdf.embedJpg(makeNoiseJpeg(100, 80)), { x: 0, y: 0, width: 500, height: 400 })
  lines.forEach((l, i) => page.drawText(l, { x: options.arabic ? 470 - font.widthOfTextAtSize(l, 14) : 30, y: 300 - i * gap, size: 14, font }))
  return new Uint8Array(await pdf.save())
}

function read<T>(bytes: Uint8Array, use: (doc: ReturnType<typeof openPdf>) => T): T {
  const doc = openPdf(bytes)
  try {
    return use(doc)
  } finally {
    free(doc)
  }
}
const lines = (bytes: Uint8Array): string[] =>
  read(bytes, (d) => extractText(d, 0))
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)

/** The words, in any order: a line with a gap in it may be read as two. */
const words = (l: string[]): string[] => l.join(' ').split(' ').filter(Boolean).sort()

/** Finds, marks and applies, as the Redact panel does. */
async function redact(src: Uint8Array, word: string, fit = true) {
  const { hits } = read(src, (d) => findToRedact(d, { words: [word], patterns: [], wholeWords: false }))
  expect(hits.length).toBeGreaterThan(0)
  return apply(src, hits.flatMap((h) => h.boxes.map((box) => ({ page: h.page, box, fit }))))
}
async function apply(src: Uint8Array, marks: Array<{ page: number; box: Box; fit?: boolean }>) {
  const marked = await applyOperation(src, { op: 'redactMark', marks })
  const boxes = read(marked.bytes, (d) => redactionMarks(d).map((m) => m.box))
  const done = await applyOperation(marked.bytes, { op: 'redactApply' })
  return { lines: lines(done.bytes), values: done.note!.values!, boxes, bytes: done.bytes }
}

const TEXT = ['The first big glyph, qty (jpg) of', 'Committee in the Early [big] day', 'And the Third line, big type, of', 'Four ÉÅ (Tall) letters end here.']

describe('the lines above and below a mark stay', () => {
  it.each([22, 17, 15, 13, 12])('14 pt text, lines %i pt apart', async (gap) => {
    const r = await redact(await pdfWith(TEXT, gap), 'Committee')
    expect(r.lines).toEqual([TEXT[0], 'in the Early [big] day', TEXT[2], TEXT[3]])
    expect(r.values).toMatchObject({ leftover: 0, partly: 0 })
  })

  it('also with a mark as tall as the font, and on a rotated page', async () => {
    for (const rotate of [0, 90, 180, 270])
      for (const fit of [true, false]) {
        const r = await redact(await pdfWith(TEXT, 17, { rotate }), 'Third line', fit)
        expect(words(r.lines)).toEqual(words([TEXT[0]!, TEXT[1]!, 'And the , big type, of', TEXT[3]!]))
        expect(r.values).toMatchObject({ leftover: 0, partly: 0 })
      }
  })

  it.skipIf(!arabic).each([18, 16])('Arabic with vowel marks and dots, lines %i pt apart', async (gap) => {
    const text = ['يجيب عن بيت جميل في يوم', 'حضر أحمد إلى مكتبة العين', 'ثُمَّ كَتَبَ إِلَى أَخِيهِ رَدًّا', 'وانتهى الأمر']
    const src = await pdfWith(text, gap, { arabic: true })
    const before = lines(src)
    const without = (word: string): string[] => words(before).filter((w) => w !== word)
    const r = await redact(src, 'أحمد')
    expect(before[1]).toContain('أحمد')
    expect(words(r.lines)).toEqual(without('أحمد'))
    // The line with vowel marks: the word goes with every mark on it, the lines around keep theirs.
    const marked = before[2]!.split(' ')[3]!
    expect(marked.replace(/[^ء-ي]/g, '')).toBe('أخيه')
    const v = await redact(src, 'أخيه')
    expect(words(v.lines)).toEqual(without(marked))
    for (const x of [r, v]) expect(x.values).toMatchObject({ leftover: 0, partly: 0 })
  })

  it('a name wrapped onto the next line goes from both, and nothing else', async () => {
    for (const gap of [17, 14]) {
      const r = await redact(await pdfWith(['A big glyph (first) type', 'It was signed by the Secret', 'Committee in the morning', 'big (Tall) type at the end'], gap), 'Secret Committee')
      expect(r.lines).toEqual(['A big glyph (first) type', 'It was signed by the', 'in the morning', 'big (Tall) type at the end'])
      expect(r.values).toMatchObject({ leftover: 0, partly: 0 })
    }
  })

  it('a letter next to the marked word is not taken by the room around the mark', async () => {
    const r = await redact(await pdfWith(['See ill, Committee, ill.'], 17), 'Committee')
    expect(r.lines.join(' ').replace(/\s+/g, ' ')).toBe('See ill, , ill.')
  })

  it('nor is one that touches the word', async () => {
    const r = await redact(await pdfWith(['See /Committee/ and jCommitteej here'], 17), 'Committee')
    expect(r.lines.join('').replace(/\s+/g, '')).toBe('See//andjjhere')
    expect(r.values).toMatchObject({ leftover: 0, partly: 0 })
  })
})

describe('letters that had to go with a mark', () => {
  const letter = (c: string, x: number): Letter => ({ c, box: [x, 0, x + 8, 14], at: [x, 11], ink: [x + 1, 3, x + 7, 11], drawn: true, up: 'y', line: 0 })
  const mark: Box = [0, 0, 22, 14]

  it('one that only moved when the page was rewritten is not counted', () => {
    expect(partlyMarked([letter('a', 40), letter('b', 48)], [letter('a', 42), letter('b', 50)], [mark])).toEqual([])
  })

  it('one that is gone is, also when the same letter stands beside it', () => {
    const brushed = letter('a', 18)
    expect(partlyMarked([letter('m', 4), brushed, letter('a', 26)], [letter('a', 26)], [mark])).toEqual([])
    expect(partlyMarked([letter('m', 4), brushed, letter('a', 26)], [letter('a', 26)], [[0, 0, 21, 14]])).toEqual([brushed])
  })
})

describe('marks say what goes', () => {
  it('a mark from Find is as tight as its letters; a drawn one keeps its area', async () => {
    const src = await pdfWith(TEXT, 17)
    const hit = read(src, (d) => findToRedact(d, { words: ['Committee'], patterns: [], wholeWords: true })).hits[0]!.boxes[0]!
    const height = (b: Box): number => b[3] - b[1]
    const fitted = (await apply(src, [{ page: 0, box: hit, fit: true }])).boxes[0]!
    const drawn = (await apply(src, [{ page: 0, box: hit }])).boxes[0]!
    expect(height(hit)).toBeGreaterThan(19)
    // Capital height and half a point of room on each side.
    expect(height(fitted)).toBeLessThan(12.5)
    expect(height(fitted)).toBeGreaterThan(10)
    expect(height(drawn)).toBeCloseTo(height(hit) + 1, 1)
    expect(fitted[0]).toBeCloseTo(drawn[0], 1)
    expect(fitted[2]).toBeCloseTo(drawn[2], 1)
  })

  it('over a picture the mark is not made tighter: a scan shows its letters there', async () => {
    const src = await pdfWith(TEXT, 17, { picture: true })
    const hit = read(src, (d) => findToRedact(d, { words: ['Committee'], patterns: [], wholeWords: true })).hits[0]!.boxes[0]!
    const box = (await apply(src, [{ page: 0, box: hit, fit: true }])).boxes[0]!
    expect(box[3] - box[1]).toBeCloseTo(hit[3] - hit[1] + 1, 1)
  })

  it('a drawn mark across two lines takes both, and leaves the lines around it', async () => {
    const src = await pdfWith(TEXT, 17)
    const [, a, b] = read(src, (d) => extractLines(d, 0))
    // From the capitals of the second line to the baseline of the third, over their first letters.
    const r = await apply(src, [{ page: 0, box: [25, a!.box[1] + 5, a!.glyphs[8]!.box[2], b!.box[3] - 4] }])
    expect(r.lines[0]).toBe(TEXT[0])
    expect(r.lines[1]).toBe('in the Early [big] day')
    expect(r.lines[2]).not.toMatch(/And|the/)
    expect(r.lines[2]).toContain('line, big type, of')
    expect(r.lines[3]).toBe(TEXT[3])
    expect(r.values.leftover).toBe(0)
  })

  it('a letter half under a drawn mark goes, and the result says so', async () => {
    const src = await pdfWith(TEXT, 30)
    const line = read(src, (d) => extractLines(d, 0))[1]!
    // Down to 4 pt below the tops of the capitals: under half of them, more than a brush.
    const top = 100 + 30 - 10.2
    const r = await apply(src, [{ page: 0, box: [25, line.box[1] - 2, line.glyphs[8]!.box[2], top + 4] }])
    expect(r.lines[1]).not.toContain('C')
    expect(r.values.leftover).toBe(0)
    expect(Number(r.values.partly)).toBeGreaterThan(0)
  })

  it('text printed over the marked word goes with it', async () => {
    const pdf = await PDFDocument.load(await pdfWith(TEXT, 17))
    pdf.getPage(0).drawText('Overprint', { x: 32, y: 284, size: 14, font: await pdf.embedFont(StandardFonts.Helvetica) })
    const r = await redact(new Uint8Array(await pdf.save()), 'Committee')
    expect(r.lines.join(' ')).not.toMatch(/Overprint|Committee/)
    expect(r.lines).toContain(TEXT[0])
    expect(r.lines).toContain(TEXT[2])
    expect(r.values.leftover).toBe(0)
  })

  it('text in a hidden layer under the mark goes too', async () => {
    const pdf = await PDFDocument.load(await pdfWith(TEXT, 17))
    const ctx = pdf.context
    const layer = ctx.register(ctx.obj({ Type: 'OCG', Name: 'Hidden' }))
    pdf.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [layer], D: { OFF: [layer], Order: [layer] } }))
    const page = pdf.getPage(0)
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    const name = page.node.newFontDictionary('Hid', font.ref)
    page.node.setXObject(PDFName.of('unused'), ctx.register(ctx.stream('', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1] })))
    page.node.Resources()!.set(PDFName.of('Properties'), ctx.obj({ L1: layer }))
    const hex = Buffer.from('HiddenSecret').toString('hex')
    page.node.addContentStream(ctx.register(ctx.stream(`/OC /L1 BDC BT ${name.toString()} 4 Tf 40 292 Td <${hex}> Tj ET EMC`)))
    const src = new Uint8Array(await pdf.save())
    const box = read(src, (d) => extractLines(d, 0))[1]!.box
    const r = await apply(src, [{ page: 0, box: [30, box[1], 100, box[3]] }])
    const all = read(r.bytes, (d) => {
      let out = ''
      for (let n = 1; n < d.countObjects(); n++) {
        const o = d.newIndirect(n)
        if (o.isStream() && !o.get('Subtype').isName()) out += Buffer.from(o.readStream().asUint8Array()).toString('latin1')
      }
      return out
    })
    expect(all).not.toMatch(/HiddenSecret|48696464656e/i)
    expect(r.lines[0]).toBe(TEXT[0])
    expect(r.lines[2]).toBe(TEXT[2])
  })
})
