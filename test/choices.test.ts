import { describe, expect, it } from 'vitest'
import { fillForm, formFields, type FieldValue, type FormField } from '@engine/forms'
import { free, mupdf, openPdf, type PdfDoc } from '@engine/mupdf'
import { applyOperation } from '@ops/index'
import { rawPdf } from './rawpdf'

/** Drop-downs and lists whose choices have a value of their own beside the label people read (docs/decisions.md §159). */

const utf16 = (text: string): string => `<FEFF${[...text].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>`

/** One page with the given fields, 60 points tall, one under the other; `more` are objects from 20 on. */
function form(fields: string[], more: string[] = []): Uint8Array {
  const objects = fields.map((x, i) => `<</Type/Annot/Subtype/Widget/F 4/P 3 0 R/FT/Ch/T(f${i})/Rect[50 ${330 - 70 * i} 250 ${390 - 70 * i}]${x}>>`)
  const list = objects.map((_f, i) => `${5 + i} 0 R`).join(' ')
  return rawPdf([
    `<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[${list}]/DA(/F1 12 Tf 0 g)/DR<</Font<</F1 4 0 R>>>>>>>>`,
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 400]/Annots[${list}]>>`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>',
    ...objects,
    ...Array.from({ length: 15 - objects.length }, () => 'null'),
    ...more
  ])
}

function look<T>(bytes: Uint8Array, read: (doc: PdfDoc) => T): T {
  const doc = openPdf(bytes)
  try {
    return read(doc)
  } finally {
    free(doc)
  }
}
const fieldsOf = (bytes: Uint8Array): FormField[] => look(bytes, (d) => formFields(d))
const kept = (bytes: Uint8Array, i: number): { v: string; i: string } =>
  look(bytes, (d) => {
    const f = d.getTrailer().get('Root').get('AcroForm').get('Fields').get(i)
    return { v: f.get('V').toString(), i: f.get('I').toString() }
  })
/** What the field's own drawing says. */
const drawn = (bytes: Uint8Array, i: number): string =>
  look(bytes, (d) => {
    const page = d.loadPage(0) as mupdf.PDFPage
    const text = page.getWidgets()[i]!.toDisplayList().toStructuredText('').asText().trim()
    free(page)
    return text
  })
const pick = (pdf: Uint8Array, index: number, value: FieldValue['value']): Promise<Uint8Array> => fillForm(pdf, [{ page: 0, index, value }])

const COUNTRIES = '/Ff 131072/Opt[[(AE)(United Arab Emirates)][(SA)(Saudi Arabia)][(KW)(Kuwait)]]'

describe('choices with a value and a label', () => {
  it('are shown by their labels, the chosen one by its position', () => {
    const [combo, list, none] = fieldsOf(form([`${COUNTRIES}/V(SA)`, '/Opt[[(1)(One)][(2)(Two)]]/V(2)', COUNTRIES]))
    expect(combo).toMatchObject({ kind: 'combo', value: 'Saudi Arabia', chosen: [1], options: ['United Arab Emirates', 'Saudi Arabia', 'Kuwait'] })
    expect(list).toMatchObject({ kind: 'list', value: 'Two', chosen: [1] })
    expect(none).toMatchObject({ value: '', chosen: [] })
  })

  it('are saved by their value, with their position, and drawn by their label', async () => {
    const pdf = form([`${COUNTRIES}/V(AE)`, '/Opt[[(1)(One)][(2)(Two)][(3)(Three)]]/V(1)/I[0]'])
    const { bytes } = await applyOperation(pdf, { op: 'fillForm', values: [{ page: 0, index: 0, value: 2 }, { page: 0, index: 1, value: 2 }] })
    expect(kept(bytes, 0)).toEqual({ v: '(KW)', i: '[2]' })
    expect(kept(bytes, 1)).toEqual({ v: '(3)', i: '[2]' })
    expect(drawn(bytes, 0)).toBe('Kuwait')
    expect(drawn(bytes, 1)).toBe('One\nTwo\nThree')
    expect(fieldsOf(bytes).map((f) => f.value)).toEqual(['Kuwait', 'Three'])
  })

  it('may share one value: the position tells them apart', async () => {
    const pdf = form(['/Ff 131072/Opt[[(0)(None)][(1)(Morning)][(1)(Evening)]]/V(1)/I[2]'])
    expect(fieldsOf(pdf)[0]).toMatchObject({ value: 'Evening', chosen: [2] })
    const out = await pick(pdf, 0, 1)
    expect(kept(out, 0)).toEqual({ v: '(1)', i: '[1]' })
    expect(fieldsOf(out)[0]).toMatchObject({ value: 'Morning', chosen: [1] })
  })

  it('can be named by label or by value, and a stale position does not count', async () => {
    const pdf = form([`${COUNTRIES}/V(KW)/I[0]`])
    expect(fieldsOf(pdf)[0]!.chosen).toEqual([2])
    expect(kept(await pick(pdf, 0, 'Saudi Arabia'), 0).v).toBe('(SA)')
    expect(kept(await pick(pdf, 0, 'AE'), 0)).toEqual({ v: '(AE)', i: '[0]' })
    // A label left where the value belongs, as other programs (and we, before) wrote it.
    expect(fieldsOf(form([`${COUNTRIES}/V(Kuwait)`]))[0]!.chosen).toEqual([2])
    await expect(pick(pdf, 0, 7)).rejects.toThrow()
  })

  it('other words typed into an editable drop-down are kept as they are', async () => {
    const out = await pick(form([`${COUNTRIES.replace('131072', '393216')}/V(AE)/I[0]`]), 0, 'Oman')
    expect(kept(out, 0)).toEqual({ v: '(Oman)', i: 'null' })
    expect(fieldsOf(out)[0]).toMatchObject({ value: 'Oman', chosen: [] })
    expect(drawn(out, 0)).toBe('Oman')
  })

  it('several chosen in one list are all shown', () => {
    expect(fieldsOf(form(['/Ff 2097152/Opt[[(1)(One)][(2)(Two)][(3)(Three)]]/V[(1)(3)]/I[0 2]']))[0]).toMatchObject({ value: 'One, Three', chosen: [0, 2] })
  })
})

describe('plain choices', () => {
  it('are saved and drawn as before, Arabic included', async () => {
    const pdf = form(['/Ff 131072/Opt[(Dubai)(Sharjah)]', `/Ff 131072/Opt[(Dubai)${utf16('الشارقة')}]`])
    const out = await fillForm(pdf, [{ page: 0, index: 0, value: 'Sharjah' }, { page: 0, index: 1, value: 1 }])
    expect(kept(out, 0).v).toBe('(Sharjah)')
    expect(fieldsOf(out).map((f) => f.value)).toEqual(['Sharjah', 'الشارقة'])
    expect(drawn(out, 0)).toBe('Sharjah')
    expect(drawn(out, 1)).not.toBe('')
  })

  it('a value shown in two places is drawn in both, and kept once', async () => {
    const widget = (y: number): string => `<</Type/Annot/Subtype/Widget/F 4/P 3 0 R/Parent 20 0 R/V(Dubai)/Rect[50 ${y} 250 ${y + 20}]>>`
    const pdf = rawPdf([
      '<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[20 0 R]/DA(/F1 12 Tf 0 g)>>>>',
      '<</Type/Pages/Kids[3 0 R]/Count 1>>',
      '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 400]/Annots[4 0 R 5 0 R]>>',
      widget(300),
      widget(200),
      ...Array.from({ length: 14 }, () => 'null'),
      '<</FT/Ch/Ff 131072/T(city)/Opt[(Dubai)(Sharjah)]/V(Dubai)/Kids[4 0 R 5 0 R]>>'
    ])
    const out = await pick(pdf, 0, 1)
    expect(fieldsOf(out).map((f) => f.value)).toEqual(['Sharjah', 'Sharjah'])
    expect([drawn(out, 0), drawn(out, 1)]).toEqual(['Sharjah', 'Sharjah'])
  })
})
