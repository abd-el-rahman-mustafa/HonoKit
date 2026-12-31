import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFName } from 'pdf-lib'
import { applyRedactions, redactionMarks, removeRedactionMark } from '@engine/redact'
import { free, mupdf, openPdf } from '@engine/mupdf'
import { extractText } from '@engine/text'

/** Marks as other programs write them (decisions §157): one per phrase, a shape for each line it runs over. */

const OPTIONS = { fill: [0, 0, 0] as [number, number, number], sanitize: false }

/** Three lines at y 700, 670 and 640, and the marks given. */
async function sample(marks: object[]): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([400, 800])
  const font = await pdf.embedFont('Helvetica')
  for (const [text, x, y] of [['open one', 50, 700], ['SECRET', 250, 700], ['HIDDEN', 50, 670], ['open two', 250, 670], ['open three', 50, 640]] as const) page.drawText(text, { x, y, size: 14, font })
  page.node.set(PDFName.of('Annots'), pdf.context.obj(marks.map((m) => pdf.context.register(pdf.context.obj({ Type: 'Annot', Subtype: 'Redact', ...m })))))
  return new Uint8Array(await pdf.save())
}

const quad = (x0: number, y0: number, x1: number, y1: number): number[] => [x0, y1, x1, y1, x0, y0, x1, y0]
const read = (bytes: Uint8Array): string => {
  const doc = openPdf(bytes)
  const text = extractText(doc, 0)
  free(doc)
  return text
}
const PHRASE = { Rect: [45, 665, 330, 715], QuadPoints: [...quad(245, 695, 330, 715), ...quad(45, 665, 120, 685)] }

describe('marks made elsewhere', () => {
  it('that run over two lines take those words and nothing between them', async () => {
    const bytes = await sample([PHRASE])
    const r = await applyRedactions(bytes, OPTIONS)
    const text = read(r.bytes)
    for (const gone of ['SECRET', 'HIDDEN']) expect(text).not.toContain(gone)
    for (const kept of ['open one', 'open two', 'open three']) expect(text).toContain(kept)
    expect(r).toMatchObject({ leftover: 0, areas: 2, pages: 1 })
    // Nothing is painted over the words that stay.
    const doc = openPdf(r.bytes)
    const page = doc.loadPage(0)
    const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false)
    const at = (x: number, y: number): number => pix.getPixels()[(800 - y) * pix.getStride() + x]!
    expect([at(150, 705), at(180, 675), at(260, 705), at(60, 675)]).toEqual([255, 255, 0, 0])
    free(pix, page, doc)
  })

  it('are listed line by line and removed as one', async () => {
    const bytes = await sample([PHRASE])
    const doc = openPdf(bytes)
    const marks = redactionMarks(doc)
    free(doc)
    expect(marks.map((m) => m.box.map(Math.round))).toEqual([[245, 85, 330, 105], [45, 115, 120, 135]])
    const after = openPdf(removeRedactionMark(bytes, 0, marks[1]!.box))
    expect(redactionMarks(after)).toEqual([])
    free(after)
  })

  it('that cover nothing are not counted as applied', async () => {
    const empty = { Rect: [100, 100, 100, 100] }
    await expect(applyRedactions(await sample([empty]), OPTIONS)).rejects.toThrow('Mark something')
    const r = await applyRedactions(await sample([empty, { Rect: [245, 695, 330, 715] }]), OPTIONS)
    expect(r.areas).toBe(1)
    expect(read(r.bytes)).not.toContain('SECRET')
    const doc = openPdf(r.bytes)
    expect(doc.findPage(0).get('Annots').length ?? 0).toBe(0)
    free(doc)
  })
})
