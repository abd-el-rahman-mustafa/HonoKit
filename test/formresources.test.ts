import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFName, PDFString } from 'pdf-lib'
import { applyRedactions, markForRedaction } from '@engine/redact'
import { eraseArea } from '@engine/edit'
import { ownFormResources } from '@engine/formresources'
import { free, mupdf, openPdf } from '@engine/mupdf'

/**
 * Drawings that borrow their fonts, colours and patterns from the page (no /Resources of their own)
 * must come through a redaction or an erase elsewhere on the page unchanged (decisions §157).
 */

const MARK: [number, number, number, number] = [20, 20, 120, 60]
const BOX = [0, 0, 300, 400]

/** Two pages drawing the same `content`, with one of everything a form can borrow in the pages' shared resources. */
async function sample(content: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const c = pdf.context
  const font = (await pdf.embedFont('Helvetica')).ref
  const form = (text: string, extra: object = {}) => c.register(c.flateStream(text, { Type: 'XObject', Subtype: 'Form', BBox: BOX, Group: { S: 'Transparency', CS: 'DeviceRGB' }, ...extra }))
  const tile = c.register(c.stream('1 0 0 rg 0 0 5 10 re f 0 0 1 rg 5 0 5 10 re f', { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} }))
  const mask = form('/Half gs 1 g 20 60 200 60 re f', { Group: { S: 'Transparency', CS: 'DeviceGray' } })
  const square = c.register(c.stream('10 0 d0 /Half gs 0 0 10 10 re f'))
  const type3 = c.register(c.obj({ Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 10, 10], FontMatrix: [0.1, 0, 0, 0.1, 0, 0], FirstChar: 65, LastChar: 65, Widths: [10], Encoding: { Type: 'Encoding', Differences: [65, 'A'] }, CharProcs: { A: square } }))
  const resources = c.register(
    c.obj({
      Font: { F1: font, T3: type3 },
      Pattern: { P1: tile },
      ExtGState: { Half: { ca: 0.5, Note: PDFString.of('n') }, Mask: { SMask: { S: 'Luminosity', G: mask } } },
      XObject: {
        Tiled: form('/Pattern cs /P1 scn 20 60 200 60 re f'),
        Words: form('BT /F1 30 Tf 20 80 Td (Beside the mark) Tj ET'),
        Outer: form('q 1 0 0 1 0 100 cm /Words Do Q /Tiled Do'),
        Secret: form('BT /F1 14 Tf 30 355 Td (SECRET) Tj ET'),
      },
    })
  )
  // Alike objects, which the clean-up on saving makes one of, so that the rest is numbered anew.
  for (let i = 0; i < 6; i++) pdf.catalog.set(PDFName.of(`Same${i}`), c.register(c.obj({ A: 1, B: [2, 3] })))
  for (let i = 0; i < 2; i++) {
    const page = pdf.addPage([300, 400])
    page.node.set(PDFName.of('Contents'), c.register(c.stream(content)))
    page.node.set(PDFName.of('Resources'), resources)
  }
  return new Uint8Array(await pdf.save({ useObjectStreams: false }))
}

/** A page's pixels below the mark. */
function below(bytes: Uint8Array, page: number): Buffer {
  const doc = openPdf(bytes)
  const p = doc.loadPage(page)
  const pix = p.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false)
  const out = Buffer.from(new Uint8Array(pix.getPixels()).subarray(70 * pix.getStride()))
  free(pix, p, doc)
  return out
}

const DRAWN = { pattern: '/Tiled Do', words: '/Words Do', nested: '/Outer Do', mask: 'q /Mask gs 0 0.5 0 rg 0 0 300 200 re f Q', glyphs: 'BT /T3 60 Tf 20 60 Td (A A) Tj ET' }

describe('drawings that borrow from the page', () => {
  it('come through a redaction and an erase elsewhere on the page', async () => {
    for (const [name, drawn] of Object.entries(DRAWN)) {
      const bytes = await sample(`/Secret Do ${drawn}`)
      const was = below(bytes, 0)
      expect(was.some((v) => v < 200), name).toBe(true)
      const { bytes: out, leftover } = await applyRedactions(markForRedaction(bytes, [{ page: 0, box: MARK }]), { fill: [0, 0, 0], sanitize: false })
      expect(leftover).toBe(0)
      expect(below(out, 0).equals(was), `${name} redacted`).toBe(true)
      expect(below(out, 1).equals(below(bytes, 1)), `${name}, the other page`).toBe(true)
      expect(below(eraseArea(bytes, 0, MARK), 0).equals(was), `${name} erased`).toBe(true)
    }
  })

  it('keep nothing of what was removed', async () => {
    const pdf = await PDFDocument.load(await sample(`/Secret Do ${Object.values(DRAWN).join(' ')}`))
    pdf.removePage(1)
    const bytes = new Uint8Array(await pdf.save())
    const out = await applyRedactions(markForRedaction(bytes, [{ page: 0, box: MARK }]), { fill: [0, 0, 0], sanitize: false })
    const doc = openPdf(out.bytes)
    let all = ''
    for (let i = 1; i < doc.countObjects(); i++) if (doc.newIndirect(i).isStream()) all += Buffer.from(doc.newIndirect(i).readStream().asUint8Array()).toString('latin1')
    free(doc)
    expect(all).not.toContain('SECRET')
    expect(all).toContain('Beside')
  })

  it('are not touched when every drawing has its own', async () => {
    const pdf = await PDFDocument.create()
    pdf.addPage([300, 400]).drawText('Plain', { x: 20, y: 60 })
    const doc = openPdf(new Uint8Array(await pdf.save()))
    expect(ownFormResources(doc, 0)).toBe(0)
    free(doc)
  })
})
