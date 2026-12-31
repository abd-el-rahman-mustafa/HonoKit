import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { free, openPdf } from '@engine/mupdf'
import { deletePages, duplicatePages, insertPdfPages, keepPages, mergePdfs, rotatePages, splitByRanges } from '@engine/pages'
import { extractText } from '@engine/text'
import { Sessions } from '../src/worker/sessions'
import { rawPdf } from './rawpdf'

/** A file whose page tree says it has fewer pages than it holds loses none of them (docs/decisions.md §159). */

const page = (content: number, parent: number): string => `<</Type/Page/Parent ${parent} 0 R/MediaBox[0 0 600 800]/Contents ${content} 0 R/Resources<</Font<</F 9 0 R>>>>>>`
const words = (text: string): [string, string] => ['', `BT /F 12 Tf 40 700 Td (${text}) Tj ET`]

/** Three pages; `kids` pages 1 to 3 in one list, or the last two under a branch of their own with its own count. */
function three(count: number, branch?: number, form = ''): Uint8Array {
  return rawPdf([
    `<</Type/Catalog/Pages 2 0 R${form}>>`,
    `<</Type/Pages/Kids[${branch === undefined ? '3 0 R 4 0 R 5 0 R' : '3 0 R 10 0 R'}]/Count ${count}>>`,
    page(6, 2),
    page(7, branch === undefined ? 2 : 10),
    page(8, branch === undefined ? 2 : 10),
    words('ONE'),
    words('TWO'),
    words('THREE'),
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    `<</Type/Pages/Parent 2 0 R/Kids[4 0 R 5 0 R]/Count ${branch ?? 2}>>`
  ])
}

function texts(bytes: Uint8Array): string[] {
  const doc = openPdf(bytes)
  try {
    return Array.from({ length: doc.countPages() }, (_, i) => extractText(doc, i).trim())
  } finally {
    free(doc)
  }
}

describe('a page tree that counts too few pages', () => {
  it.each([
    ['one list', three(2)],
    ['one list, one page', three(1)],
    ['a branch', three(2, 1)],
    ['a right branch', three(1, 2)]
  ])('keeps the pages it did not name: %s', (_name, pdf) => {
    expect(texts(deletePages(pdf, [0]))).toEqual(['TWO', 'THREE'])
    expect(texts(duplicatePages(pdf, [0]))).toEqual(['ONE', 'ONE', 'TWO', 'THREE'])
    expect(texts(keepPages(pdf, [2, 0]))).toEqual(['THREE', 'ONE'])
    expect(splitByRanges(pdf, [[0, 1], [2, 2]]).map(texts)).toEqual([['ONE', 'TWO'], ['THREE']])
  })

  it('brings every page into another document', () => {
    expect(texts(mergePdfs([{ bytes: three(2) }, { bytes: three(3) }]))).toEqual(['ONE', 'TWO', 'THREE', 'ONE', 'TWO', 'THREE'])
    expect(texts(insertPdfPages(three(3), 1, three(1)))).toEqual(['ONE', 'ONE', 'TWO', 'THREE', 'TWO', 'THREE'])
  })

  it('opens with every page, so reordering what is shown loses none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'honokit-tree-'))
    const sessions = new Sessions()
    try {
      const path = join(dir, 'a.pdf')
      writeFileSync(path, three(2))
      const info = await sessions.openFile(path)
      expect(info.pages).toHaveLength(3)
      expect(info.dirty).toBe(false)
      const { doc } = await sessions.apply(info.id, { op: 'keep', pages: [2, 1, 0] })
      const saved = await sessions.save(doc.id, join(dir, 'b.pdf'))
      expect(saved.pages).toHaveLength(3)
    } finally {
      sessions.closeAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses to rearrange a signed file with a wrong count, and still changes a page in it', () => {
    const signed = three(2, undefined, '/AcroForm<</Fields[]/SigFlags 3>>')
    expect(() => deletePages(signed, [0])).toThrow(expect.objectContaining({ key: 'error.pageTree' }))
    expect(() => splitByRanges(signed, [[0, 0]])).toThrow(expect.objectContaining({ key: 'error.pageTree' }))
    expect(texts(rotatePages(signed, [0], 90))).toEqual(['ONE', 'TWO'])
  })
})

describe('other page trees', () => {
  it('one that counts right, or too many, is left as it is', () => {
    for (const pdf of [three(3), three(7), three(3, 2)]) {
      expect(texts(pdf)).toEqual(['ONE', 'TWO', 'THREE'])
      expect(texts(deletePages(pdf, [1]))).toEqual(['ONE', 'THREE'])
    }
  })

  it('one that leads back into itself is refused, not followed for ever', () => {
    const pdf = rawPdf([
      '<</Type/Catalog/Pages 2 0 R>>',
      '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>',
      '<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]>>',
      '<</Type/Pages/Parent 2 0 R/Kids[2 0 R]/Count 1>>'
    ])
    expect(() => deletePages(pdf, [0])).toThrow()
  })
})
