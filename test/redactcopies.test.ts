import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFHexString, PDFName, PDFString, type PDFRef } from 'pdf-lib'
import { applyRedactions, markForRedaction } from '@engine/redact'
import { eraseArea } from '@engine/edit'
import { free, mupdf, openPdf } from '@engine/mupdf'
import { extractText } from '@engine/text'

/**
 * What a redaction must take besides the words on the page: other copies of them in the file, scans
 * written into the page's content, and files kept by a reply. And what it must leave: the
 * words beside the marks (decisions §157).
 */

const MARK: [number, number, number, number] = [100, 100, 300, 200]
type Doc = PDFDocument
type Make = (pdf: Doc, font: PDFRef) => { content: string; resources?: Record<string, never> | object; page?: Record<string, unknown> }

async function make(build: Make): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const font = (await pdf.embedFont('Helvetica')).ref
  const page = pdf.addPage([600, 800])
  const { content, resources = {}, page: extra = {} } = build(pdf, font)
  page.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.stream(content)))
  page.node.set(PDFName.of('Resources'), pdf.context.obj({ Font: { F1: font }, ...resources } as never))
  for (const [k, v] of Object.entries(extra)) page.node.set(PDFName.of(k), v as never)
  return new Uint8Array(await pdf.save())
}

const apply = async (bytes: Uint8Array, sanitize = false) => applyRedactions(markForRedaction(bytes, [{ page: 0, box: MARK }]), { fill: [0, 0, 0], sanitize })

/** Every object and stream of the file as text. */
function dump(bytes: Uint8Array): string {
  const doc = openPdf(bytes)
  let out = ''
  for (let i = 1; i < doc.countObjects(); i++) {
    const o = doc.newIndirect(i)
    if (o.resolve().isNull()) continue
    out += o.resolve().toString()
    if (o.isStream()) out += Buffer.from(o.readStream().asUint8Array()).toString('latin1')
  }
  free(doc)
  return out
}

const pageText = (bytes: Uint8Array): string => {
  const doc = openPdf(bytes)
  const text = extractText(doc, 0)
  free(doc)
  return text
}

/** Dark pixels under the mark with our own box blanked, and those outside it. */
function ink(bytes: Uint8Array): { under: number; outside: number } {
  const doc = openPdf(bytes)
  const named = doc.findPage(0).getInheritable('Resources').get('XObject')
  if (named.isDictionary()) named.forEach((v, k) => String(k).startsWith('HonoStamp') && v.isStream() && v.writeStream(new Uint8Array(0)))
  const page = doc.loadPage(0)
  const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false)
  const data = new Uint8Array(pix.getPixels())
  let [under, outside] = [0, 0]
  for (let y = 0; y < 800; y++)
    for (let x = 0; x < 600; x++) {
      if (data[y * pix.getStride() + x]! > 128) continue
      if (x > 102 && x < 298 && y > 102 && y < 198) under++
      else if (x < 98 || x > 302 || y < 98 || y > 202) outside++
    }
  free(pix, page, doc)
  return { under, outside }
}

describe('other copies of what was redacted', () => {
  it("go from the page's private data, its metadata and its forms, also without the option", async () => {
    const bytes = await make((pdf, font) => {
      const c = pdf.context
      const xmp = (text: string) => c.register(c.stream(text, { Type: 'Metadata', Subtype: 'XML' }))
      pdf.catalog.set(PDFName.of('Metadata'), xmp('<x><dc:title>KEPT TITLE</dc:title><xmp:Thumbnails><rdf:li><xmpGImg:image>SMALLPICTURE</xmpGImg:image></rdf:li></xmp:Thumbnails></x>'))
      const form = c.register(c.stream('BT /F1 12 Tf 120 650 Td (SECRET) Tj 0 -300 Td (KEPT) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: { Font: { F1: font } }, Metadata: xmp('FORMNOTES'), PieceInfo: { App: { Private: PDFString.of('FORMCOPY') } } }))
      return { content: '/X1 Do', resources: { XObject: { X1: form } }, page: { Metadata: xmp('PAGENOTES'), PieceInfo: c.obj({ App: { Private: c.register(c.stream('PAGECOPY')) } }) } }
    })
    for (const word of ['SECRET', 'SMALLPICTURE', 'FORMNOTES', 'FORMCOPY', 'PAGENOTES', 'PAGECOPY']) expect(dump(bytes)).toContain(word)
    const all = dump((await apply(bytes)).bytes)
    for (const word of ['SECRET', 'SMALLPICTURE', 'FORMNOTES', 'FORMCOPY', 'PAGENOTES', 'PAGECOPY']) expect(all, word).not.toContain(word)
    expect(all).toContain('KEPT TITLE')
    expect(all).toContain('KEPT')
  })

  it("go from the form's XFA data with the field", async () => {
    const bytes = await make((pdf) => {
      const c = pdf.context
      const field = c.register(c.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('SECRETVALUE'), Rect: [120, 640, 220, 660] }))
      pdf.catalog.set(PDFName.of('AcroForm'), c.obj({ Fields: [field], XFA: [PDFString.of('datasets'), c.register(c.stream('<name>SECRETVALUE</name>'))] }))
      return { content: 'BT /F1 12 Tf 50 300 Td (KEPT) Tj ET', page: { Annots: c.obj([field]) } }
    })
    expect(dump((await apply(bytes)).bytes)).not.toContain('SECRETVALUE')
  })

  it('an attached file goes with the option on, whatever hangs on its comment', async () => {
    for (const extra of ['none', 'reply', 'popup', 'inline popup']) {
      const bytes = await make((pdf) => {
        const c = pdf.context
        const file = c.register(c.obj({ Type: 'Filespec', F: PDFString.of('a.txt'), EF: { F: c.register(c.stream('ATTACHEDFILE', { Type: 'EmbeddedFile' })) } }))
        const note = c.register(c.obj({ Type: 'Annot', Subtype: 'FileAttachment', Rect: [400, 400, 420, 420], FS: file }))
        const reply = { Type: 'Annot', Subtype: 'Text', Rect: [400, 400, 420, 420], IRT: note, Contents: PDFHexString.of('5245') }
        const popup = { Type: 'Annot', Subtype: 'Popup', Rect: [400, 400, 520, 520], Parent: note }
        const more = extra === 'reply' ? [c.register(c.obj(reply))] : extra === 'popup' ? [c.register(c.obj(popup))] : extra === 'inline popup' ? [c.obj(popup)] : []
        return { content: 'BT /F1 12 Tf 120 650 Td (SECRET) Tj ET', page: { Annots: c.obj([note, ...more]) } }
      })
      expect(dump((await apply(bytes, true)).bytes), extra).not.toContain('ATTACHEDFILE')
      expect(dump((await apply(bytes, false)).bytes), extra).toContain('ATTACHEDFILE')
    }
  })
})

describe("a one-colour scan written into the page's content", () => {
  const black = String.fromCharCode(0).repeat(60)
  const hex = '00'.repeat(60)

  it('loses what is under the mark, and only that', async () => {
    for (const image of [`BI /Width 24 /Height 20 /BitsPerComponent 1 /ImageMask true ID ${black}\nEI`, `BI /W 24 /H 20 /BPC 1 /IM true /D [0 1] /F [/AHx] /DP [null] ID ${hex}>\nEI`]) {
      const drawn = `0 g q 400 0 0 200 50 550 cm ${image} Q 0 g 20 20 30 30 re f`
      for (const form of [false, true]) {
        const bytes = await make((pdf) =>
          form
            ? { content: '/X1 Do', resources: { XObject: { X1: pdf.context.register(pdf.context.stream(drawn, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] })) } } }
            : { content: drawn }
        )
        const was = ink(bytes)
        expect(was.under).toBeGreaterThan(18000)
        const now = ink((await apply(bytes)).bytes)
        expect(now.under, `${form}`).toBe(0)
        // The scan's own pixels are large; the ones the mark cuts through go with it.
        expect(now.outside).toBeGreaterThan(was.outside * 0.8)
      }
    }
  })
})

describe('words beside a mark in a block that saves its state', () => {
  it('stay, in their own colour and place', async () => {
    const blocks = {
      moved: 'BT /F1 12 Tf 110 650 Td (SECRET) Tj 0 -140 Td q 100 0 Td (AAA) Tj Q (BBB) Tj 0 -40 Td (CCC) Tj ET BT /F1 12 Tf 72 300 Td (NEXT) Tj ET',
      coloured: '0 0 1 rg BT /F1 12 Tf 110 650 Td (SECRET) Tj 0 -140 Td q 1 0 0 rg /F1 20 Tf 3 Tc (AAA) Tj Q (BBB) Tj 0 -40 Td (CCC) Tj ET BT /F1 12 Tf 72 300 Td (NEXT) Tj ET',
      nested: 'BT /F1 12 Tf 110 650 Td (SECRET) Tj 0 -140 Td q 0.5 g q /DeviceRGB cs 1 0 0 scn (AAA) Tj Q (BBB) Tj Q 0 -40 Td (CCC) Tj ET BT /F1 12 Tf 72 300 Td (NEXT) Tj ET',
    }
    const image = (bytes: Uint8Array): Buffer => {
      const doc = openPdf(bytes)
      const page = doc.loadPage(0)
      const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false)
      // From below the mark to the end of the page.
      const out = Buffer.from(new Uint8Array(pix.getPixels()).subarray(210 * pix.getStride()))
      free(pix, page, doc)
      return out
    }
    for (const [name, content] of Object.entries(blocks)) {
      const bytes = await make(() => ({ content }))
      const words = pageText(bytes).replace('SECRET', '').split(/\s+/).filter(Boolean)
      expect(words.join('')).toBe('AAABBBCCCNEXT')
      const { bytes: out, leftover } = await apply(bytes)
      expect(leftover).toBe(0)
      expect(pageText(out).split(/\s+/).filter(Boolean), name).toEqual(words)
      expect(image(out).equals(image(bytes)), name).toBe(true)
      const erased = eraseArea(bytes, 0, MARK)
      expect(pageText(erased).split(/\s+/).filter(Boolean), name).toEqual(words)
      expect(image(erased).equals(image(bytes)), name).toBe(true)
    }
  })
})
