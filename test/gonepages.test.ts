import { describe, expect, it } from 'vitest'
import { formFields } from '@engine/forms'
import { free, openPdf, type PdfDoc } from '@engine/mupdf'
import { deletePages, keepPages, splitByRanges } from '@engine/pages'
import { asSaved, everything, rawPdf, type RawObject } from './rawpdf'

/**
 * A page taken out of a document is not in the saved file any more, whatever pointed at it
 * (docs/decisions.md §159).
 */

interface Parts {
  /** Extra entries of the catalogue. */
  catalog?: string
  /** Extra entries of the page that stays (object 3) and of the one that goes (object 4). */
  stays?: string
  goes?: string
  /** Objects from number 8 on. */
  more?: RawObject[]
}

/** Two pages, "STAYS" and "GOES". */
function twoPages({ catalog = '', stays = '', goes = '', more = [] }: Parts): Uint8Array {
  const page = (content: number, extra: string): string => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents ${content} 0 R/Resources<</Font<</F 7 0 R>>>>${extra}>>`
  return rawPdf([
    `<</Type/Catalog/Pages 2 0 R${catalog}>>`,
    '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>',
    page(5, stays),
    page(6, goes),
    ['', 'BT /F 12 Tf 40 700 Td (PAGE THAT STAYS) Tj ET'],
    ['', 'BT /F 12 Tf 40 700 Td (PAGE THAT GOES) Tj ET'],
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    ...more
  ])
}

const TO_GONE = '<</S/GoTo/D[4 0 R/Fit]>>'
const link = (entries: string): Parts => ({ stays: '/Annots[8 0 R]', more: [`<</Type/Annot/Subtype/Link/Rect[10 10 90 30]${entries}>>`] })
const text = (name: string, value: string, page: number, more = ''): string => `<</Type/Annot/Subtype/Widget/FT/Tx/T(${name})/V(${value})/P ${page} 0 R/Rect[10 10 90 30]${more}>>`

function look<T>(bytes: Uint8Array, read: (doc: PdfDoc) => T): T {
  const doc = openPdf(bytes)
  try {
    return read(doc)
  } finally {
    free(doc)
  }
}

describe('nothing keeps a removed page in the file', () => {
  const cases: Record<string, Parts> = {
    'the calculation order of the form': { catalog: '/AcroForm<</Fields[8 0 R 9 0 R]/CO[9 0 R 8 0 R]>>', stays: '/Annots[8 0 R]', goes: '/Annots[9 0 R]', more: [text('a', 'KEPT VALUE', 3), text('b', 'PAGE THAT GOES', 4)] },
    'an article bead': { catalog: '/Threads[10 0 R]', stays: '/B[8 0 R]', goes: '/B[9 0 R]', more: ['<</Type/Bead/T 10 0 R/P 3 0 R/N 9 0 R/V 9 0 R/R[0 0 1 1]>>', '<</Type/Bead/P 4 0 R/N 8 0 R/V 8 0 R/R[0 0 1 1]>>', '<</Type/Thread/F 8 0 R>>'] },
    'a comment that names the wrong page': { stays: '/Annots[8 0 R]', more: ['<</Type/Annot/Subtype/Text/Rect[10 10 30 30]/P 4 0 R>>'] },
    'a reply to a comment on it': { stays: '/Annots[8 0 R]', goes: '/Annots[9 0 R]', more: ['<</Type/Annot/Subtype/Text/Rect[10 10 30 30]/IRT 9 0 R/P 3 0 R>>', '<</Type/Annot/Subtype/Text/Rect[10 10 30 30]/Contents(PAGE THAT GOES)/P 4 0 R>>'] },
    'a second action of a link': link(`/A<</S/URI/URI(https://example.com)/Next${TO_GONE}>>`),
    'a list of further actions': link(`/A<</S/URI/URI(https://example.com)/Next[${TO_GONE} <</S/Named/N/NextPage>>]>>`),
    'an action when the pointer comes near': link(`/AA<</E${TO_GONE}>>`),
    'a link through objects of their own': { stays: '/Annots[8 0 R]', more: ['<</Type/Annot/Subtype/Link/Rect[10 10 90 30]/AA<</E 9 0 R>>>>', '<</S/GoTo/D 10 0 R>>', '[4 0 R/Fit]'] },
    'an action when the page opens': { stays: `/AA<</O${TO_GONE}>>` },
    'a second action when the file opens': { catalog: `/OpenAction<</S/JavaScript/JS(x)/Next${TO_GONE}>>` },
    'a second action of a bookmark': { catalog: '/Outlines 8 0 R', more: ['<</First 9 0 R/Last 9 0 R/Count 1>>', `<</Parent 8 0 R/Title(T)/A<</S/URI/URI(https://example.com)/Next${TO_GONE}>>>>`] },
    'the names of pages': { catalog: '/Names<</Pages<</Names[(gone) 4 0 R(kept) 3 0 R]>>>>' },
    'a program’s private data': { stays: '/PieceInfo<</Tool<</Private<</Seen[3 0 R 4 0 R]>>>>>>' },
    'the text of the tags': {
      catalog: '/StructTreeRoot 8 0 R/Outlines 11 0 R',
      stays: '/StructParents 0',
      goes: '/StructParents 1',
      more: ['<</Type/StructTreeRoot/K[9 0 R 10 0 R]/ParentTree<</Nums[0[9 0 R]1[10 0 R]]>>>>', '<</S/P/P 8 0 R/Pg 3 0 R/K 0>>', '<</S/P/P 8 0 R/Pg 4 0 R/K 0/ActualText(PAGE THAT GOES)>>', '<</First 12 0 R/Last 12 0 R/Count 1>>', '<</Parent 11 0 R/Title(T)/SE 10 0 R/Dest[3 0 R/Fit]>>']
    }
  }
  it.each(Object.entries(cases))('%s', (_name, parts) => {
    const pdf = twoPages(parts)
    const deleted = everything(asSaved(deletePages(pdf, [1])))
    expect(deleted).toContain('PAGE THAT STAYS')
    expect(deleted).not.toContain('PAGE THAT GOES')
    // Extract is the same operation with the other list.
    expect(everything(asSaved(keepPages(pdf, [0])))).not.toContain('PAGE THAT GOES')
  })

  it('the parts Split writes hold their own pages only', () => {
    const [first, second] = splitByRanges(twoPages({}), [[0, 0], [1, 1]]).map(everything)
    expect(first).toContain('PAGE THAT STAYS')
    expect(first).not.toContain('PAGE THAT GOES')
    expect(second).toContain('PAGE THAT GOES')
    expect(second).not.toContain('PAGE THAT STAYS')
  })
})

describe('the parts Split writes', () => {
  it('keep the fonts their pages took from the page tree', () => {
    // The objects in use come last, so that writing the file without the others renumbers them.
    const unused = Array.from({ length: 12 }, () => '<</Unused true>>')
    const page = '<</Type/Page/Parent 14 0 R/MediaBox[0 0 600 800]/Contents 17 0 R>>'
    const pdf = rawPdf([
      '<</Type/Catalog/Pages 14 0 R>>',
      ...unused,
      '<</Type/Pages/Kids[15 0 R 16 0 R]/Count 2/Resources<</Font<</F 18 0 R>>>>>>',
      page,
      page,
      ['', 'BT /F 12 Tf 40 700 Td (Words) Tj ET'],
      '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'
    ])
    for (const part of splitByRanges(pdf, [[0, 0], [1, 1], [0, 1]])) {
      look(part, (d) => {
        for (let i = 0; i < d.countPages(); i++) expect(d.findPage(i).getInheritable('Resources').get('Font').get('F').get('BaseFont').asName()).toBe('Helvetica')
      })
    }
  })
})

describe('what leads elsewhere is kept', () => {
  it('the other actions of a chain, on either side of the removed one', () => {
    const open = `<</S/JavaScript/JS(first)/Next<</S/GoTo/D[4 0 R/Fit]/Next<</S/JavaScript/JS(last)>>>>>>`
    const out = asSaved(deletePages(twoPages({ catalog: `/OpenAction${open}`, ...link('/AA<</E<</S/GoTo/D[3 0 R/Fit]>>>>') }), [1]))
    look(out, (d) => {
      const action = d.getTrailer().get('Root').get('OpenAction')
      expect(action.get('JS').asString()).toBe('first')
      expect(action.get('Next').get('JS').asString()).toBe('last')
      const near = d.findPage(0).get('Annots').get(0).get('AA').get('E')
      expect(near.get('D').get(0).asIndirect()).toBe(d.findPage(0).asIndirect())
    })
  })

  it('a reply stays as a comment, a review state of a comment that went does not', () => {
    const more = [
      '<</Type/Annot/Subtype/Text/Rect[10 10 30 30]/Contents(my answer)/IRT 11 0 R/P 3 0 R>>',
      '<</Type/Annot/Subtype/Text/Rect[10 10 30 30]/State(Accepted)/StateModel(Review)/IRT 11 0 R/Popup 10 0 R/P 3 0 R>>',
      '<</Type/Annot/Subtype/Popup/Rect[10 10 30 30]/Parent 9 0 R/P 3 0 R>>',
      '<</Type/Annot/Subtype/Text/Rect[10 10 30 30]/P 4 0 R>>'
    ]
    look(deletePages(twoPages({ stays: '/Annots[8 0 R 9 0 R 10 0 R]', goes: '/Annots[11 0 R]', more }), [1]), (d) => {
      const annots = d.findPage(0).get('Annots')
      expect(annots.length).toBe(1)
      expect(annots.get(0).get('Contents').asString()).toBe('my answer')
      expect(annots.get(0).get('IRT').isNull()).toBe(true)
    })
  })

  it('the calculation order of the fields that stay, and the names of the pages that stay', () => {
    const parts = {
      catalog: '/AcroForm<</Fields[8 0 R 9 0 R 10 0 R]/CO[10 0 R 9 0 R 8 0 R]>>/Names<</Pages<</Names[(gone) 4 0 R(kept) 3 0 R]>>>>',
      stays: '/Annots[8 0 R 10 0 R]',
      goes: '/Annots[9 0 R]',
      more: [text('a', '1', 3), text('b', '2', 4), text('c', '3', 3)]
    }
    look(deletePages(twoPages(parts), [1]), (d) => {
      const root = d.getTrailer().get('Root')
      const order = root.get('AcroForm').get('CO')
      expect([0, 1].map((i) => order.get(i).get('T').asString())).toEqual(['c', 'a'])
      expect(order.length).toBe(2)
      const names = root.get('Names').get('Pages').get('Names')
      expect(names.length).toBe(2)
      expect(names.get(0).asString()).toBe('kept')
      expect(names.get(1).asIndirect()).toBe(d.findPage(0).asIndirect())
    })
  })

  it('a field whose widgets do not say their page keeps the one on the page that stays', () => {
    const widget = '<</Type/Annot/Subtype/Widget/Parent 8 0 R/Rect[10 10 90 30]>>'
    const parts = { catalog: '/AcroForm<</Fields[8 0 R]>>', stays: '/Annots[9 0 R]', goes: '/Annots[10 0 R]', more: ['<</FT/Tx/T(both)/V(value)/Kids[9 0 R 10 0 R]>>', widget, widget] }
    look(deletePages(twoPages(parts), [1]), (d) => {
      const field = d.getTrailer().get('Root').get('AcroForm').get('Fields').get(0)
      expect(field.get('Kids').length).toBe(1)
      expect(field.get('Kids').get(0).asIndirect()).toBe(d.findPage(0).get('Annots').get(0).asIndirect())
      expect(formFields(d).map((f) => f.value)).toEqual(['value'])
    })
  })

  it('article threads and everything else when only the order changes', () => {
    const pdf = twoPages({ catalog: '/Threads[10 0 R]', stays: '/B[8 0 R]', goes: '/B[9 0 R]', more: ['<</Type/Bead/T 10 0 R/P 3 0 R/N 9 0 R/V 9 0 R/R[0 0 1 1]>>', '<</Type/Bead/P 4 0 R/N 8 0 R/V 8 0 R/R[0 0 1 1]>>', '<</Type/Thread/F 8 0 R>>'] })
    look(keepPages(pdf, [1, 0]), (d) => {
      expect(d.getTrailer().get('Root').get('Threads').length).toBe(1)
      expect(d.findPage(0).get('B').length).toBe(1)
    })
  })
})
