import { describe, expect, it } from 'vitest'
import { fillForm, formFields } from '@engine/forms'
import { free, openPdf, type PdfDoc } from '@engine/mupdf'
import { deletePages, duplicatePages, keepPages } from '@engine/pages'
import { rawPdf } from './rawpdf'

/** Fields on a repeated page stay one field, in step, also when they are under another (docs/decisions.md §159). */

const TICK = '/AP<</N<</Yes 12 0 R/Off 12 0 R>>>>'
const widget = (name: string, y: number, entries: string, parent = '/Parent 5 0 R'): string => `<</Type/Annot/Subtype/Widget/F 4/P 3 0 R/T(${name})${parent}/Rect[50 ${y} 250 ${y + 20}]${entries}>>`

/** A page with a text, a drop-down, a tick box and two radio buttons; the first three under one field "person", or on their own. */
function form(nested = true): Uint8Array {
  const parent = nested ? '/Parent 5 0 R' : ''
  return rawPdf([
    `<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[${nested ? '5 0 R' : '6 0 R 7 0 R 8 0 R'} 9 0 R]/CO[7 0 R 6 0 R]/DA(/F1 12 Tf 0 g)/DR<</Font<</F1 4 0 R>>>>>>>>`,
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 400]/Annots[6 0 R 7 0 R 8 0 R 10 0 R 11 0 R]>>',
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>',
    '<</T(person)/Kids[6 0 R 7 0 R 8 0 R]>>',
    widget('name', 340, '/FT/Tx/AA<</C<</S/JavaScript/JS(calc)>>/Fo<</S/JavaScript/JS(focus)>>>>', parent),
    widget('city', 300, '/FT/Ch/Ff 131072/Opt[(Dubai)(Sharjah)]/V(Dubai)', parent),
    widget('agree', 260, `/FT/Btn/AS/Off/V/Off${TICK}`, parent),
    '<</FT/Btn/Ff 32768/T(size)/V/Off/Kids[10 0 R 11 0 R]>>',
    '<</Type/Annot/Subtype/Widget/F 4/P 3 0 R/Parent 9 0 R/AS/Off/Rect[50 220 70 240]/AP<</N<</S 12 0 R/Off 12 0 R>>>>>>',
    '<</Type/Annot/Subtype/Widget/F 4/P 3 0 R/Parent 9 0 R/AS/Off/Rect[80 220 100 240]/AP<</N<</L 12 0 R/Off 12 0 R>>>>>>',
    ['/Type/XObject/Subtype/Form/BBox[0 0 20 20]', '0 0 20 20 re S']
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
/** Each page's fields, as name, value and tick. */
const onPages = (bytes: Uint8Array): string[][] =>
  look(bytes, (d) => Array.from({ length: d.countPages() }, (_, p) => formFields(d, p).map((f) => `${f.name}=${f.kind === 'checkbox' || f.kind === 'radio' ? (f.checked ? 'on' : 'off') : f.value}`)))

const VALUES = (page: number): Parameters<typeof fillForm>[1] => [
  { page, index: 0, value: 'Mariam' },
  { page, index: 1, value: 1 },
  { page, index: 2, value: true },
  { page, index: 4, value: true }
]

describe('a page repeated with its fields', () => {
  it.each([true, false])('has the same fields twice, filled in from either page (under another field: %s)', async (nested) => {
    const pdf = duplicatePages(form(nested), [0])
    const person = nested ? 'person.' : ''
    const filled = [`${person}name=Mariam`, `${person}city=Sharjah`, `${person}agree=on`, 'size=off', 'size=on']
    for (const page of [0, 1]) expect(onPages(await fillForm(pdf, VALUES(page)))).toEqual([filled, filled])
    const once = await fillForm(pdf, VALUES(0))
    expect(onPages(await fillForm(once, [{ page: 1, index: 2, value: false }])).map((p) => p[2])).toEqual([`${person}agree=off`, `${person}agree=off`])
  })

  it('keeps the field tree sound: one field of each name, in its place', () => {
    look(keepPages(form(), [0, 0, 0]), (d) => {
      const acro = d.getTrailer().get('Root').get('AcroForm')
      expect(acro.get('Fields').length).toBe(2)
      const person = acro.get('Fields').get(0)
      expect(person.get('T').asString()).toBe('person')
      const kids = Array.from({ length: person.get('Kids').length }, (_, i) => person.get('Kids').get(i))
      expect(kids.map((k) => k.get('T').asString())).toEqual(['name', 'city', 'agree'])
      for (const field of kids) {
        expect(field.get('Parent').asIndirect()).toBe(person.asIndirect())
        expect(field.get('Subtype').isNull()).toBe(true)
        expect(field.get('Kids').length).toBe(3)
        for (let i = 0; i < 3; i++) {
          expect(field.get('Kids').get(i).get('T').isNull()).toBe(true)
          expect(field.get('Kids').get(i).get('P').asIndirect()).toBe(d.findPage(i).asIndirect())
        }
      }
      // The calculation order names the fields, and their scripts are theirs, not the widgets'.
      const order = acro.get('CO')
      expect([0, 1].map((i) => order.get(i).get('T').asString())).toEqual(['city', 'name'])
      expect(kids[0]!.get('AA').get('C').get('JS').asString()).toBe('calc')
      expect(kids[0]!.get('Kids').get(0).get('AA').get('C').isNull()).toBe(true)
      expect(kids[0]!.get('Kids').get(1).get('AA').get('Fo').get('JS').asString()).toBe('focus')
    })
  })

  it('leaves one of each again when the copy is deleted', () => {
    expect(onPages(deletePages(duplicatePages(form(), [0]), [1]))).toEqual([['person.name=', 'person.city=Dubai', 'person.agree=off', 'size=off', 'size=off']])
  })
})

describe('a name repeated in separate fields', () => {
  it('drop-downs and tick boxes follow each other, as texts do', async () => {
    const twin = (entries: string): string[] => [340, 300].map((y) => widget('same', y, entries, ''))
    const pdf = (entries: string): Uint8Array =>
      rawPdf([
        '<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[5 0 R 6 0 R]/DA(/F1 12 Tf 0 g)>>>>',
        '<</Type/Pages/Kids[3 0 R]/Count 1>>',
        '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 400]/Annots[5 0 R 6 0 R]>>',
        'null',
        ...twin(entries),
        ...Array.from({ length: 5 }, () => 'null'),
        ['/Type/XObject/Subtype/Form/BBox[0 0 20 20]', '0 0 20 20 re S']
      ])
    const city = await fillForm(pdf('/FT/Ch/Ff 131072/Opt[(Dubai)(Sharjah)]/V(Dubai)'), [{ page: 0, index: 1, value: 1 }])
    expect(onPages(city)).toEqual([['same=Sharjah', 'same=Sharjah']])
    const tick = await fillForm(pdf(`/FT/Btn/AS/Off/V/Off${TICK}`), [{ page: 0, index: 1, value: true }])
    expect(onPages(tick)).toEqual([['same=on', 'same=on']])
    expect(onPages(await fillForm(tick, [{ page: 0, index: 0, value: false }]))).toEqual([['same=off', 'same=off']])
  })
})
