import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFName } from 'pdf-lib'
import { applyRedactions, markForRedaction } from '@engine/redact'
import { free, mupdf, openPdf } from '@engine/mupdf'

/**
 * A picture or words painted with a pattern, or shown through a soft mask, must leave the file with
 * the drawing the redaction takes, not only the page (decisions §157). Some programs paint every
 * picture as a pattern.
 */

const SIZE: [number, number] = [300, 200]
const MARK: [number, number, number, number] = [100, 50, 200, 150]
const BOX = [0, 0, 300, 200]

interface Pages {
  /** Each page's content. */
  pages: string[]
  /** One resource dictionary for all pages, or one for each. */
  shared?: boolean
}

/** Pages that can use /P1 (a pattern holding a picture and the word SECRET), /G1 (a mask of the same) and /X1, a form with no resources of its own. */
async function sample({ pages, shared = false }: Pages, form = '/Pattern cs /P1 scn 120 70 60 60 re f'): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const c = pdf.context
  const font = (await pdf.embedFont('Helvetica')).ref
  const image = c.register(c.stream(new Uint8Array([10, 200, 60, 120]), { Type: 'XObject', Subtype: 'Image', Width: 2, Height: 2, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Marker: 'PICTUREMARKER' }))
  const inner = '0.3 g 0 0 300 200 re f q 60 0 0 60 120 70 cm /Im Do Q BT /F1 20 Tf 120 90 Td (SECRET) Tj ET'
  const Resources = { Font: { F1: font }, XObject: { Im: image } }
  const pattern = c.register(c.stream(inner, { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: BOX, XStep: 300, YStep: 200, Resources }))
  const group = c.register(c.stream(inner, { Type: 'XObject', Subtype: 'Form', BBox: BOX, Group: { S: 'Transparency', CS: 'DeviceGray' }, Resources }))
  const x1 = c.register(c.stream(form, { Type: 'XObject', Subtype: 'Form', BBox: BOX }))
  const resources = () => c.obj({ Font: { F2: font }, Pattern: { P1: pattern }, ExtGState: { G1: { SMask: { S: 'Luminosity', G: group } }, G2: { ca: 0.5 } }, XObject: { X1: x1 } })
  const one = c.register(resources())
  for (const content of pages) {
    const page = pdf.addPage(SIZE)
    page.node.set(PDFName.of('Contents'), c.register(c.stream(content)))
    page.node.set(PDFName.of('Resources'), shared ? one : resources())
  }
  return new Uint8Array(await pdf.save())
}

const redact = async (bytes: Uint8Array): Promise<Uint8Array> => (await applyRedactions(markForRedaction(bytes, [{ page: 0, box: MARK }]), { fill: [0, 0, 0], sanitize: false })).bytes

/** Whether the word or the picture is anywhere in the file. */
function holds(bytes: Uint8Array): { word: boolean; picture: boolean } {
  const doc = openPdf(bytes)
  const out = { word: false, picture: false }
  for (let i = 1; i < doc.countObjects(); i++) {
    const o = doc.newIndirect(i)
    if (!o.isStream()) continue
    if (o.get('Marker').toString() === '/PICTUREMARKER') out.picture = true
    if (Buffer.from(o.readStream().asUint8Array()).toString('latin1').includes('SECRET')) out.word = true
  }
  free(doc)
  return out
}

function picture(bytes: Uint8Array, page: number): string {
  const doc = openPdf(bytes)
  const p = doc.loadPage(page)
  const pix = p.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false)
  const out = Buffer.from(pix.getPixels()).toString('base64')
  free(pix, p, doc)
  return out
}

const PATTERN = '/Pattern cs /P1 scn 110 60 80 80 re f'
const MASKED = 'q /G1 gs 1 0 0 rg 110 60 80 80 re f Q'

describe('what a pattern or a soft mask shows, under a mark', () => {
  it('leaves the file with it', async () => {
    for (const shared of [false, true])
      for (const content of [PATTERN, `q ${PATTERN} Q 0 g 5 5 10 10 re f`, MASKED, `/G1 gs 1 0 0 rg 110 60 80 80 re f`, '/X1 Do']) {
        const bytes = await sample({ pages: [content, '0 g 5 5 10 10 re f'], shared })
        expect(holds(bytes)).toEqual({ word: true, picture: true })
        expect(holds(await redact(bytes)), `${content} shared ${shared}`).toEqual({ word: false, picture: false })
      }
  })

  it('stays where another page still draws it', async () => {
    for (const other of [PATTERN, MASKED, '/X1 Do']) {
      const bytes = await sample({ pages: [PATTERN, other], shared: true })
      const out = await redact(bytes)
      expect(picture(out, 1), other).toBe(picture(bytes, 1))
    }
  })

  it('stays where the page itself still draws it beside the mark', async () => {
    for (const beside of ['/Pattern cs /P1 scn 10 10 60 60 re f', 'q /G1 gs 1 0 0 rg 10 10 60 60 re f Q', 'q /G1 gs Q q /G2 gs 0 g 10 10 60 60 re f Q']) {
      const bytes = await sample({ pages: [`${PATTERN} ${beside}`, '0 g 5 5 10 10 re f'] })
      const alone = await sample({ pages: [beside, '0 g 5 5 10 10 re f'] })
      expect(picture(await redact(bytes), 0), beside).toBe(picture(await redact(alone), 0))
    }
  })

  it("keeps a font a form on another page finds in the page's resources", async () => {
    const bytes = await sample({ pages: ['BT /F2 20 Tf 120 90 Td (Gone) Tj ET', '/X1 Do'], shared: true }, 'BT /F2 20 Tf 20 20 Td (Kept) Tj ET')
    const out = await redact(bytes)
    expect(picture(out, 1)).toBe(picture(bytes, 1))
  })
})
