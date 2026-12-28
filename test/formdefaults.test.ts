import { describe, expect, it } from 'vitest'
import { free, mupdf, newPdf, openPdf, type PdfDoc } from '@engine/mupdf'
import { insertPdfPages, mergePdfs } from '@engine/pages'

/**
 * Fields brought in from another file keep the font, text size and alignment their own form gave
 * them, also when this form uses the same font name for another font (docs/decisions.md §155).
 */

interface Form {
  /** The font each name stands for in the form's resources. */
  fonts: Record<string, string>
  /** The field's own default appearance; without one it takes the form's. */
  da?: string
  formDa?: string
  formQ?: number
  /** An encoding that is not the usual one, so two Helveticas are not the same font. */
  greek?: boolean
}

function form(name: string, f: Form): Uint8Array {
  const doc = newPdf()
  try {
    doc.insertPage(-1, doc.addPage([0, 0, 300, 300], 0, {}, ''))
    const page = doc.findPage(0)
    const fonts = doc.newDictionary()
    for (const [key, base] of Object.entries(f.fonts)) {
      const font = doc.newDictionary()
      font.put('Type', doc.newName('Font'))
      font.put('Subtype', doc.newName('Type1'))
      font.put('BaseFont', doc.newName(base))
      if (f.greek) {
        const differences = doc.newArray()
        differences.push(65)
        differences.push(doc.newName('Alpha'))
        const encoding = doc.newDictionary()
        encoding.put('Differences', differences)
        font.put('Encoding', encoding)
      }
      fonts.put(key, doc.addObject(font))
    }
    const field = doc.newDictionary()
    field.put('Type', doc.newName('Annot'))
    field.put('Subtype', doc.newName('Widget'))
    field.put('FT', doc.newName('Tx'))
    field.put('T', doc.newString(name))
    if (f.da) field.put('DA', doc.newString(f.da))
    const rect = doc.newArray()
    for (const v of [20, 20, 200, 44]) rect.push(v)
    field.put('Rect', rect)
    const ref = doc.addObject(field)
    const annots = doc.newArray()
    annots.push(ref)
    page.put('Annots', annots)
    const fields = doc.newArray()
    fields.push(ref)
    const dr = doc.newDictionary()
    dr.put('Font', fonts)
    const acro = doc.newDictionary()
    acro.put('Fields', fields)
    acro.put('DR', dr)
    if (f.formDa) acro.put('DA', doc.newString(f.formDa))
    if (f.formQ !== undefined) acro.put('Q', f.formQ)
    doc.getTrailer().get('Root').put('AcroForm', acro)
    return new Uint8Array(doc.saveToBuffer('').asUint8Array())
  } finally {
    free(doc)
  }
}

interface Seen {
  da: string
  /** The font that default appearance names, as the form's resources have it. */
  font: string
  q: number
}

/** Each field as a reader sees it: its own entries, else the form's. */
function fieldsOf(bytes: Uint8Array): { fields: Seen[]; fonts: number } {
  const doc: PdfDoc = openPdf(bytes)
  try {
    const acro = doc.getTrailer().get('Root').get('AcroForm')
    const fonts = acro.get('DR').get('Font')
    const own = (o: mupdf.PDFObject, key: string): mupdf.PDFObject => (o.get(key).isNull() ? acro.get(key) : o.get(key))
    const list = acro.get('Fields')
    let count = 0
    fonts.forEach(() => void count++)
    return {
      fonts: count,
      fields: Array.from({ length: list.length }, (_, i) => {
        const da = own(list.get(i), 'DA').asString()
        const key = /\/(\S+)\s+[\d.]+\s+Tf/.exec(da)![1]!.replace(/#([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
        const font = fonts.get(key)
        const q = own(list.get(i), 'Q')
        return { da, font: font.isDictionary() ? font.get('BaseFont').asName() : '', q: q.isNumber() ? q.asNumber() : 0 }
      })
    }
  } finally {
    free(doc)
  }
}

const helvetica = form('a', { fonts: { F1: 'Helvetica' }, da: '/F1 18 Tf 0 g' })
const courier = form('b', { fonts: { F1: 'Courier' }, da: '/F1 12 Tf 1 0 0 rg' })

describe('fields from another form', () => {
  it('keep their font when this form has another one of that name', async () => {
    const { fields } = fieldsOf(insertPdfPages(helvetica, 1, courier, [0]))
    expect(fields.map((f) => f.font)).toEqual(['Helvetica', 'Courier'])
    // The size and colour are as they were, and this form's own field is not touched.
    expect(fields[1]!.da).toMatch(/^\/\S+ 12 Tf 1 0 0 rg$/)
    expect(fields[0]!.da).toBe('/F1 18 Tf 0 g')
  })

  it('share one font when the same form comes in again', async () => {
    const once = insertPdfPages(helvetica, 1, courier, [0])
    const { fields, fonts } = fieldsOf(insertPdfPages(once, 2, courier, [0]))
    expect(fields.map((f) => f.font)).toEqual(['Helvetica', 'Courier', 'Courier'])
    expect(fonts).toBe(2)
  })

  it('leave the names alone when both forms mean the same font', async () => {
    const { fields, fonts } = fieldsOf(insertPdfPages(helvetica, 1, form('b', { fonts: { F1: 'Helvetica' }, da: '/F1 12 Tf 0 g' }), [0]))
    expect(fields[1]!.da).toBe('/F1 12 Tf 0 g')
    expect(fonts).toBe(1)
  })

  it('tell two fonts apart by their letters, not only by their name', async () => {
    const { fonts } = fieldsOf(insertPdfPages(helvetica, 1, form('b', { fonts: { F1: 'Helvetica' }, da: '/F1 12 Tf 0 g', greek: true }), [0]))
    expect(fonts).toBe(2)
  })

  it('read a font name written with an escaped letter', async () => {
    const { fields } = fieldsOf(insertPdfPages(helvetica, 1, form('b', { fonts: { F1: 'Courier' }, da: '/F#31 12 Tf 0 g' }), [0]))
    expect(fields[1]!.font).toBe('Courier')
  })

  it('keep the look and alignment their form gave them all', async () => {
    const a = form('a', { fonts: { F1: 'Helvetica' }, formDa: '/F1 18 Tf 0 g' })
    const b = form('b', { fonts: { F1: 'Courier' }, formDa: '/F1 9 Tf 0 g', formQ: 2 })
    const { fields } = fieldsOf(await mergePdfs([{ bytes: a }, { bytes: b }] as never))
    expect(fields.map((f) => [f.font, f.q])).toEqual([['Helvetica', 0], ['Courier', 2]])
    expect(fields[0]!.da).toBe('/F1 18 Tf 0 g')
    expect(fields[1]!.da).toContain(' 9 Tf')
  })
})
