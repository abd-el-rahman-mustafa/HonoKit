import { describe, expect, it } from 'vitest'
import { fillForm } from '@engine/forms'
import { free, mupdf, openPdf, type PdfDoc } from '@engine/mupdf'
import { compacted } from '@engine/sharing'
import { rawPdf } from './rawpdf'

/**
 * A form that leaves drawing its fields to the reader (/NeedAppearances) shows all of them after one
 * is filled in, not only that one (docs/decisions.md §159).
 */

const utf16 = (text: string): string => `<FEFF${[...text].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>`
const EMPTY = '/AP<</N 40 0 R>>'

/** The first field is an empty text field; the others are in rows 30 points apart below it. */
function form(others: string[], entries = '/NeedAppearances true'): Uint8Array {
  const fields = ['/FT/Tx', ...others].map((x, i) => `<</Type/Annot/Subtype/Widget/F 4/P 3 0 R${x.includes('/T(') ? '' : `/T(f${i})`}/Rect[50 ${row(i)} 250 ${row(i) + 20}]${x}>>`)
  const list = fields.map((_f, i) => `${6 + i} 0 R`).join(' ')
  return rawPdf([
    `<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[${list}]/DA(/F1 12 Tf 0 g)/DR<</Font<</F1 5 0 R>>>>${entries}>>>>`,
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 400]/Contents 4 0 R/Annots[${list}]>>`,
    ['', 'q Q'],
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>',
    ...fields,
    ...Array.from({ length: 34 - fields.length }, () => 'null'),
    ['/Type/XObject/Subtype/Form/BBox[0 0 200 20]', '/Tx BMC EMC'],
    ['/Type/XObject/Subtype/Form/BBox[0 0 200 20]/Resources<</Font<</F1 5 0 R>>>>', '/Tx BMC BT /F1 12 Tf 2 5 Td (1,234.50 AED) Tj ET EMC'],
    ['/Type/XObject/Subtype/Form/BBox[0 0 200 20]/Resources<</Font<</F1 5 0 R>>>>', '/Tx BMC BT /F1 12 Tf 60 5 Td (as drawn) Tj ET EMC']
  ])
}
const row = (i: number): number => 340 - 30 * i

function look<T>(bytes: Uint8Array, read: (doc: PdfDoc) => T): T {
  const doc = openPdf(bytes)
  try {
    return read(doc)
  } finally {
    free(doc)
  }
}

/** What readers show of field `i` once the form no longer asks them to draw: its own drawing. */
function drawing(bytes: Uint8Array, i: number): { ink: number; text: string; field: string } {
  return look(bytes, (d) => {
    const page = d.loadPage(0) as mupdf.PDFPage
    const w = page.getWidgets()[i]!
    const ap = w.getObject().get('AP')
    if (!ap.isDictionary()) return { ink: 0, text: '', field: w.getObject().resolve().toString() }
    const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false, true)
    const px = pixmap.getPixels()
    let ink = 0
    for (let y = 400 - row(i) - 19; y < 400 - row(i) - 1; y++) for (let x = 51; x < 249; x++) if (px[y * pixmap.getStride() + x]! < 128) ink++
    const text = w.toDisplayList().toStructuredText('').asText().trim()
    free(pixmap, page)
    return { ink, text, field: w.getObject().resolve().toString() }
  })
}
const flag = (bytes: Uint8Array): boolean => look(bytes, (d) => !d.getTrailer().get('Root').get('AcroForm').get('NeedAppearances').isNull())
const fill = (pdf: Uint8Array): Promise<Uint8Array> => fillForm(pdf, [{ page: 0, index: 0, value: 'new' }])

describe('filling one field of a form the reader draws', () => {
  it.each([
    ['a text without a drawing', '/FT/Tx/V(already filled)', 'already filled'],
    ['a text with an empty drawing', `/FT/Tx/V(already filled)${EMPTY}`, 'already filled'],
    ['a text whose drawing shows an older value', '/FT/Tx/V(newer)/AP<</N 42 0 R>>', 'newer'],
    ['one letter per box', '/FT/Tx/Ff 16777216/MaxLen 8/V(123)', '1\n2\n3'],
    ['a drop-down', `/FT/Ch/Ff 131072/Opt[(x)(y)]/V(y)${EMPTY}`, 'y'],
    ['a drop-down whose values have labels', '/FT/Ch/Ff 131072/Opt[[(AE)(Emirates)][(KW)(Kuwait)]]/V(KW)', 'Kuwait'],
    ['a list', '/FT/Ch/Opt[(only one)]/V(only one)', 'only one']
  ])('keeps %s', async (_name, field, shown) => {
    const out = await fill(form([field]))
    expect(flag(out)).toBe(false)
    expect(drawing(out, 0).text).toBe('new')
    expect(drawing(out, 1).text).toBe(shown)
    expect(drawing(out, 1).ink).toBeGreaterThan(15)
    expect(drawing(compacted(out), 1).ink).toBeGreaterThan(15)
  })

  it('keeps Arabic values, shaped', async () => {
    const out = await fill(form([`/FT/Tx/V${utf16('مرحبا')}`, `/FT/Ch/Ff 131072/Opt[[(1)${utf16('الشارقة')}]]/V(1)`]))
    expect(drawing(out, 1).ink).toBeGreaterThan(40)
    expect(drawing(out, 2).ink).toBeGreaterThan(40)
  })

  it('keeps ticks and radio buttons, and turns on the state the value names', async () => {
    const states = '/AP<</N<</On 40 0 R/Off 40 0 R>>>>'
    const out = await fill(form(['/FT/Btn/V/Yes/AS/Yes/MK<</CA(4)>>', '/FT/Btn/V/Yes/MK<</CA(8)>>', `/FT/Btn/V/On/AS/Off${states}`, '/FT/Btn/Ff 32768/V/a/AS/a/MK<</CA(l)/BC[0]>>', '/FT/Btn/V/Off/MK<</CA(4)/BC[0]>>', '/FT/Btn/Ff 65536/MK<</CA(Press)>>']))
    expect(flag(out)).toBe(false)
    for (const i of [1, 2, 3, 4, 6]) expect(drawing(out, i).ink, `field ${i}`).toBeGreaterThan(15)
    expect(drawing(out, 3).field).toContain('/AS/On')
    expect(drawing(out, 5).field).toContain('/AP')
    // A box that is off can still be ticked: it has both states.
    const ticked = await fillForm(out, [{ page: 0, index: 5, value: true }])
    expect(drawing(ticked, 5).ink).toBeGreaterThan(drawing(out, 5).ink + 15)
  })

  it('leaves a drawing that already shows the value, also in the field’s own number format', async () => {
    const pdf = form(['/FT/Tx/V(as drawn)/AP<</N 42 0 R>>', '/FT/Tx/V(1234.5)/AP<</N 41 0 R>>/AA<</F<</S/JavaScript/JS(x)>>>>'])
    const out = await fill(pdf)
    expect(flag(out)).toBe(false)
    expect(drawing(out, 1).field).toContain('/AP<</N 42 0 R>>')
    expect(drawing(out, 2).text).toBe('1,234.50 AED')
  })

  it('still leaves the drawing to the reader when a field cannot be drawn', async () => {
    const out = await fill(form(['/FT/Btn/Ff 65536/MK<</I 40 0 R>>', '/FT/Tx/V(already filled)']))
    expect(flag(out)).toBe(true)
    expect(drawing(out, 2).ink).toBeGreaterThan(15)
  })

  it('does not say how long a password is, and does not touch a form that draws its own fields', async () => {
    const secret = await fill(form(['/FT/Tx/Ff 8192/V(hunter2)']))
    expect(drawing(secret, 1).text).toBe('')
    const own = await fill(form(['/FT/Tx/V(already filled)'], ''))
    expect(drawing(own, 1).field).not.toContain('/AP')
  })
})
