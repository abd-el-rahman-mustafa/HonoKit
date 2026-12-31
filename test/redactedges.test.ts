import { PDFDocument, PDFName } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import { free, mupdf, openPdf } from '@engine/mupdf'
import { applyRedactions, findToRedact, markForRedaction, type RedactPattern } from '@engine/redact'
import { rowReadings } from '@engine/rowreadings'
import type { TextLine } from '@engine/text'
import { blockState, flatBlocks } from '@engine/textblocks'

/** Less usual ways to write what a redaction must find or keep (docs/decisions.md §157). Invented data only. */

/** One line whose given letters read as other characters (a ToUnicode map). */
async function pdfReading(text: string, reads: Record<string, number> = {}): Promise<Uint8Array> {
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
function found(bytes: Uint8Array, pattern: RedactPattern): string[] {
  const doc = openPdf(bytes)
  const hits = findToRedact(doc, { words: [], patterns: [pattern], wholeWords: false }).hits.map((h) => h.text)
  free(doc)
  return hits
}

describe('patterns', () => {
  it('a phone number of seven digits after its label, and not without one', async () => {
    expect(found(await pdfReading('Tel 1234567'), 'phone')).toEqual(['1234567'])
    expect(found(await pdfReading('Order 1234567'), 'phone')).toEqual([])
  })

  it('a number with a mark that shows nothing inside it', async () => {
    for (const mark of [0x200e, 0x200f, 0x200b, 0x2060]) {
      expect(found(await pdfReading('ID 784-1990~-1234567-1', { '~': mark }), 'emiratesId'), mark.toString(16)).toHaveLength(1)
      expect(found(await pdfReading('Tel 050 12~3 4567', { '~': mark }), 'phone'), mark.toString(16)).toHaveLength(1)
    }
  })

  it('a date that starts with the month in Arabic', async () => {
    // The letters of "مارس" on an ordinary font, drawn left to right and read so.
    const bytes = await pdfReading('abcd 5, 2026', { a: 0x633, b: 0x631, c: 0x627, d: 0x645 })
    expect(found(bytes, 'date').length + found(await pdfReading('dcba 5, 2026', { a: 0x633, b: 0x631, c: 0x627, d: 0x645 }), 'date').length).toBeGreaterThan(0)
  })
})

describe('a row in pieces', () => {
  it('reads Arabic-Indic digits from left to right', () => {
    const line = (text: string, x: number): TextLine => ({ text, box: [x, 0, x + text.length * 10, 10], glyphs: [...text].map((c, i) => ({ c, box: [x + i * 10, 0, x + i * 10 + 10, 10] })) }) as unknown as TextLine
    const [row] = rowReadings([line('٧٨٤', 0), line('-', 30), line('١٩٩٠', 40)])
    expect(row!.readings.map((r) => r.units.join('').trim())).toContain('٧٨٤-١٩٩٠')
  })
})

describe('a colour set back after a saved state in a text block', () => {
  const flat = (source: string): string => flatBlocks(source, blockState()).text.replace(/\s+/g, ' ')
  it('keeps its space, whatever the space is called or however it was chosen', () => {
    for (const name of ['CS', 'cs', 'Cs1']) expect(flat(`/${name} cs 0.2 sc BT q /${name} cs 0.5 sc (a) Tj Q (b) Tj ET`)).toBe(`/${name} cs 0.2 sc BT /${name} cs 0.5 sc (a) Tj /${name} cs 0.2 sc (b) Tj ET`)
    expect(flat('1 0 0 rg 0 1 0 sc BT q 0 g (a) Tj Q (b) Tj ET')).toBe('1 0 0 rg 0 1 0 sc BT 0 g (a) Tj 1 0 0 rg 0 1 0 sc (b) Tj ET')
  })
})

describe('resources with other letters in their names', () => {
  it('stay where the page draws with them', async () => {
    const pdf = await PDFDocument.create()
    const c = pdf.context
    const tile = c.register(c.stream('1 0 0 rg 0 0 5 10 re f', { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} }))
    // "é" as UTF-8 and as Latin-1, both met in real files.
    for (const name of ['P#C3#A9', 'P#E9']) {
      const page = pdf.addPage([300, 300])
      const form = c.register(c.stream(`/Pattern cs /${name} scn 20 60 200 60 re f`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 300] }))
      page.node.set(PDFName.of('Contents'), c.register(c.stream(`q /Pattern cs /${name} scn 20 140 200 60 re f Q /X Do`)))
      const patterns = c.obj({})
      ;(patterns as unknown as { set(k: PDFName, v: unknown): void }).set(PDFName.of(name), tile)
      page.node.set(PDFName.of('Resources'), c.obj({ Pattern: patterns, XObject: { X: form } }))
    }
    const bytes = new Uint8Array(await pdf.save())
    const draw = (b: Uint8Array, p: number): Buffer => {
      const doc = openPdf(b)
      const page = doc.loadPage(p)
      const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false)
      const out = Buffer.from(new Uint8Array(pix.getPixels()).subarray(60 * pix.getStride()))
      free(pix, page, doc)
      return out
    }
    const { bytes: out } = await applyRedactions(markForRedaction(bytes, [0, 1].map((page) => ({ page, box: [20, 10, 100, 40] as [number, number, number, number] }))), { fill: [0, 0, 0], sanitize: false })
    for (const p of [0, 1]) {
      expect(draw(bytes, p).some((v) => v === 0)).toBe(true)
      expect(draw(out, p).equals(draw(bytes, p)), `page ${p + 1}`).toBe(true)
    }
  })
})
