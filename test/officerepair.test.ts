import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { embedFace } from '@engine/fonts'
import { exportOffice, modelOf } from '@engine/office'
import { xmlSafe } from '@engine/office/build'
import { directedRuns } from '@engine/office/bidiruns'
import type { ParagraphBlock, TableBlock } from '@engine/office/model'
import { restoreDrawn, restoreSwallowed, seatClusters, type Drawn, type Glyph, type StyleRun } from '@engine/paragraphs'

/**
 * PDF to Word and PowerPoint against what real files showed (2026-12-01): Word refusing a file whose
 * text map gave a control code, Word reversing mixed Arabic and English lines, letters MuPDF's text
 * lost from Chrome's Arabic, words with a letter mapped to nothing, and Arabic printed left to right.
 */

const BASE = { removeTatweel: true, digits: 'keep' as const, pageBreaks: false, pictureFolder: 'pictures' }
const words = (b: ParagraphBlock): string => b.runs.map((r) => r.text).join('')
const ar = (...cps: number[]): string => String.fromCodePoint(...cps)

/** A glyph as MuPDF reads Chrome's Arabic (9 pt Segoe UI, baseline 100); 0 wide for a cluster's letters and marks. */
const glyph = (c: string, x: number, width: number): Glyph => ({
  c,
  width,
  box: [x, 91, x + width, 103],
  origin: [x, 100],
  family: 'Segoe UI',
  font: 'SegoeUI',
  size: 9,
  colour: [0, 0, 0],
  bold: false,
  italic: false,
  kind: 'sans'
})
const drawn = (s: string, x: number, advance: number): Drawn => ({ s, font: 'SegoeUI', x, y: 100, advance })
const text = (pieces: Array<{ glyphs: Glyph[] }>): string => pieces.flatMap((p) => p.glyphs.map((g) => g.c)).join('')

const stream = (s: string): string => `<< /Length ${s.length} >>\nstream\n${s}\nendstream`

/** A PDF of these objects (1 0 R the catalog). */
function pdfOf(objects: string[]): Uint8Array {
  let pdf = '%PDF-1.7\n'
  const offsets: number[] = []
  objects.forEach((o, i) => {
    offsets.push(pdf.length)
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(pdf)
}

describe('PDF to Office: repairs from real files (2026-12-01)', () => {
  it('drops the codes XML may not carry (Word refused a file with U+0008 after a full stop)', () => {
    const bad = `signed.${String.fromCharCode(8)} Next${String.fromCharCode(0x1f)} line${String.fromCharCode(0xffff)}`
    expect(xmlSafe(bad)).toBe('signed. Next line')
    // Tab, line feed and carriage return are allowed.
    expect(xmlSafe('a\tb\nc\rd')).toBe('a\tb\nc\rd')
  })

  it('marks an English stretch in an Arabic line with LRM for Word and with an embedding for PowerPoint', () => {
    const run = (t: string): StyleRun => ({ text: t, size: 10, colour: [0, 0, 0], bold: false, italic: false, kind: 'sans', family: 'Arial', font: 'Arial' })
    const line = [run(`${ar(0x631, 0x627, 0x633, 0x644, 0x646, 0x627)} fin@example.ae ${ar(0x623, 0x648)}`)]
    const word = directedRuns(line, true, 'lrm').map((r) => r.text).join('')
    const deck = directedRuns(line, true).map((r) => r.text).join('')
    // Word does not end an embedding at POP DIRECTIONAL FORMATTING: no embedding for Word at all.
    expect(word).not.toMatch(/[\u202a\u202c]/)
    expect(word).toContain('\u200efin@example.ae\u200e')
    expect(deck).toContain('\u202afin@example.ae\u202c')
  })

  it('puts back a letter MuPDF lost under the mark drawn before it ("يحلّ" read "يح ّ")', () => {
    const shadda = glyph(ar(0x651), 110, 0)
    const pieces = [{ glyphs: [glyph(ar(0x64a), 100, 5), glyph(ar(0x62d), 105, 5), shadda] }]
    restoreSwallowed([drawn(ar(0x644), 110, 3)], pieces)
    expect(text(pieces)).toBe(ar(0x64a, 0x62d, 0x644, 0x651))
    const lam = pieces[0]!.glyphs[2]!
    expect(lam.width).toBe(3)
    // Its height is a letter's, not the mark's.
    expect(lam.box[1]).toBe(91)
    // A letter the text already has there is not added twice.
    restoreSwallowed([drawn(ar(0x644), 110, 3)], pieces)
    expect(text(pieces)).toBe(ar(0x64a, 0x62d, 0x644, 0x651))
  })

  it('turns a space MuPDF made up back into the letter drawn there ("الحالات" read "الح لات")', () => {
    const made = glyph(' ', 104, 2.2)
    const pieces = [{ glyphs: [glyph(ar(0x62d), 100, 4), made, glyph(ar(0x644), 106.2, 3)] }]
    restoreDrawn([drawn(ar(0x627), 104, 2.2)], pieces)
    expect(text(pieces)).toBe(ar(0x62d, 0x627, 0x644))
    expect(made.width).toBe(2.2)
    // A space really drawn there stays a space.
    const real = [{ glyphs: [glyph(ar(0x62d), 100, 4), glyph(' ', 104, 2.2), glyph(ar(0x644), 106.2, 3)] }]
    restoreDrawn([drawn(ar(0x627), 104, 2.2), drawn(' ', 104, 2.2)], real)
    expect(text(real)).toBe(`${ar(0x62d)} ${ar(0x644)}`)
  })

  it('leaves a letter-spaced heading alone: a dotless glyph drawn beside its dotted letter is no loss', () => {
    // Chrome draws "ج" as the dotless "ح" glyph; the text has the ج at zero width beside it.
    const pieces = [{ glyphs: [glyph(ar(0x62c), 104.6, 0), glyph(' ', 104, 3), glyph(ar(0x647), 108, 4)] }]
    restoreDrawn([drawn(ar(0x62d), 104, 3)], pieces)
    expect(text(pieces)).toBe(`${ar(0x62c)} ${ar(0x647)}`)
  })

  it("puts back a lam-alef's alef when the text kept only the lam, before it as MuPDF gives a ligature", () => {
    const pieces = [{ glyphs: [glyph(ar(0x628), 115, 5), glyph(ar(0x644), 120, 5)] }]
    restoreDrawn([drawn(ar(0x644, 0x627), 120, 5)], pieces)
    expect(text(pieces)).toBe(ar(0x628, 0x627, 0x644))
    expect(pieces[0]!.glyphs[1]!.width).toBe(0)
    // seatClusters, run between the two, leaves a line with no zero-width letters alone.
    const plain = [{ glyphs: [glyph(ar(0x628), 115, 5)] }]
    seatClusters(plain)
    expect(text(plain)).toBe(ar(0x628))
  })

  it('keeps a line with a letter mapped to nothing inside a word as a picture, not "�ood News"', async () => {
    // The file's text map gives U+FFFD for "G".
    const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <47> <FFFD> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end'
    const content = 'BT /F1 12 Tf 40 250 Td (Good News, Staff Reporter) Tj ET\nBT /F1 12 Tf 40 150 Td (Plain body text stays text.) Tj ET'
    const bytes = pdfOf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 6 0 R >>',
      stream(content),
      stream(cmap)
    ])
    const model = modelOf(bytes, { ...BASE, art: true })
    const blocks = model.pages[0]!.blocks
    const texts = blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph').map(words)
    expect(texts).toContain('Plain body text stays text.')
    expect(texts.join(' ')).not.toContain('ood')
    // The byline's place: baseline 250 from the bottom, about 40–55 from the top.
    expect(blocks.some((b) => b.kind === 'picture' && b.box[1] < 45 && b.box[3] > 50)).toBe(true)
  })

  it('reads Arabic printed left to right (its short last line on the right) as hanging from the left', async () => {
    const pdf = await PDFDocument.create()
    const page = pdf.addPage([500, 300])
    const font = await embedFace(pdf, 'arabic')
    const long = 'والتطبيق نفسه كصفحة ويب على شبكة المكتب ويأتي استخدامه على الجوال عبر'
    const short = 'المكتب في مرحلة لاحقة'
    const size = 12
    // Both lines start at the left, as a list item in a page set left to right prints them.
    page.drawText(long, { x: 40, y: 250, size, font })
    page.drawText(short, { x: 40, y: 235, size, font })
    // A right-aligned Arabic paragraph beside it for comparison.
    page.drawText(long, { x: 460 - font.widthOfTextAtSize(long, size), y: 150, size, font })
    page.drawText(short, { x: 460 - font.widthOfTextAtSize(short, size), y: 135, size, font })
    const paras = modelOf(new Uint8Array(await pdf.save()), { ...BASE, art: true }).pages[0]!.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph')
    const at = (y: number): ParagraphBlock | undefined => paras.find((p) => p.box[1] < y && p.box[3] > y)
    const left = at(55)
    const right = at(155)
    expect(left?.rtl).toBe(true)
    expect(left?.alignment).toBe('end')
    expect(left?.firstIndent).toBe(0)
    expect(right?.alignment).toBe('start')
    // PowerPoint anchors the left one at the left, the other at the right.
    const deck = await exportOffice(new Uint8Array(await pdf.save()), { ...BASE, format: 'pptx', layout: 'exact' })
    const xml = await (await JSZip.loadAsync(deck.bytes)).file('ppt/slides/slide1.xml')!.async('string')
    expect(xml).toMatch(/algn="l" rtl="1"/)
    expect(xml).toMatch(/algn="r" rtl="1"/)
  })

  it('anchors a one-line Arabic cell at the cell edge it sits against, with no room kept on the other side', async () => {
    const pdf = await PDFDocument.create()
    const page = pdf.addPage([500, 300])
    const arabic = await embedFace(pdf, 'arabic')
    const latin = await pdf.embedFont(StandardFonts.Helvetica)
    const rule = { thickness: 0.75, color: rgb(0.6, 0.6, 0.6) }
    // A two-column, three-row table: English topics on the left, Arabic decisions at their cells' left.
    for (const y of [260, 230, 200, 170]) page.drawLine({ start: { x: 40, y }, end: { x: 460, y }, ...rule })
    for (const x of [40, 200, 460]) page.drawLine({ start: { x, y: 260 }, end: { x, y: 170 }, ...rule })
    const rows = [
      ['Topic', 'القرار'],
      ['Hosting', 'جهاز افتراضي في المكتب'],
      ['Encryption', 'من طرف إلى طرف مع مفتاح الشركة']
    ]
    rows.forEach(([topic, decision], i) => {
      const y = 240 - i * 30
      page.drawText(topic!, { x: 48, y, size: 11, font: latin })
      page.drawText(decision!, { x: 208, y, size: 11, font: arabic })
    })
    const bytes = new Uint8Array(await pdf.save())
    const table = modelOf(bytes, { ...BASE, art: true }).pages[0]!.blocks.find((b): b is TableBlock => b.kind === 'table')
    expect(table).toBeDefined()
    const cells = table!.rows.flat().flatMap((c) => c.paragraphs)
    const decision = cells.find((p) => words(p).includes('مفتاح'))
    const topic = cells.find((p) => words(p) === 'Encryption')
    expect(decision?.alignment).toBe('end')
    expect(topic?.alignment).toBe('start')
    // PowerPoint: the Arabic cell's paragraph is left-aligned, with no margin on its start (right) side.
    const deck = await exportOffice(bytes, { ...BASE, format: 'pptx', layout: 'exact' })
    const xml = await (await JSZip.loadAsync(deck.bytes)).file('ppt/slides/slide1.xml')!.async('string')
    const para = /<a:p><a:pPr algn="l" rtl="1"([^>]*)>(?:(?!<\/a:p>).)*مفتاح/.exec(xml)
    expect(para).not.toBeNull()
    expect(para![1]).not.toMatch(/marL/)
  })
})
