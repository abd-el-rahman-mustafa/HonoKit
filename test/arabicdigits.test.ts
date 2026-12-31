import { PDFDocument } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import { shapedParts, visualRuns } from '@engine/bidi'
import { free, openPdf } from '@engine/mupdf'
import { paragraphs, styledLines } from '@engine/paragraphs'
import { extractText } from '@engine/text'
import { applyOperation } from '@ops/index'

/** Numbers typed with the text tools stand and read as typed (docs/decisions.md §160). */

async function blank(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.addPage([500, 200])
  return new Uint8Array(await pdf.save())
}

/** What stands on the page, left to right, by the places of its glyphs; and what the app reads there. */
function look(bytes: Uint8Array): { shown: string; read: string; paragraph: string } {
  const doc = openPdf(bytes)
  try {
    const page = doc.loadPage(0)
    const stext = page.toStructuredText('preserve-whitespace')
    const glyphs: Array<{ c: string; x: number }> = []
    stext.walk({ onChar: (c, _o, _f, _s, quad) => void (c.trim() && glyphs.push({ c, x: (quad[0] + quad[2]) / 2 })) })
    free(stext, page)
    return {
      shown: glyphs.sort((a, b) => a.x - b.x).map((g) => g.c).join(''),
      read: extractText(doc, 0),
      paragraph: paragraphs(styledLines(doc, 0)).map((p) => p.text).join('\n')
    }
  } finally {
    free(doc)
  }
}

const add = async (text: string, more: object = {}): Promise<Uint8Array> => (await applyOperation(await blank(), { op: 'addText', page: 0, x: 300, y: 80, text, size: 16, ...more })).bytes

const NUMBERS = ['٠٥/١٠/٢٠٢٦', '١٬٢٣٤٫٥٦', '١,٢٣٤.٥', '١٠:٣٠', '۱۲۳/۴۵', '1,234.56', '05/10/2026']

describe('numbers typed on a page', () => {
  it('stand and read as typed, alone and between Arabic or Latin words', async () => {
    for (const n of NUMBERS)
      for (const text of [n, `المبلغ ${n} درهم`, `Total ${n} AED`, `رقم Order ${n} هنا`]) {
        const { shown, read, paragraph } = look(await add(text))
        expect(shown, text).toContain(n)
        expect(read, text).toContain(n)
        expect(paragraph, text).toContain(n)
      }
  })

  it('part at a hyphen in Arabic text, as the bidi algorithm sets them, and keep their percent sign', async () => {
    const date = look(await add('٠٥-١٠-٢٠٢٦'))
    expect(date.shown).toBe('٢٠٢٦-١٠-٠٥')
    expect(date.read).toContain('٠٥-١٠-٢٠٢٦')
    for (const text of ['النسبة ١٥٪ فقط', 'النسبة ١٥% فقط']) expect(look(await add(text)).read).toContain(text.slice(7, 10))
    expect(look(await add('05-10-2026')).shown).toBe('05-10-2026')
  })

  it('also in a chosen font and in several styles', async () => {
    for (const more of [{ family: 'Arial' }, { spans: [{ start: 0, end: 5, style: { bold: true } }] }]) {
      const { shown, read } = look(await add('العام ٢٠٢٧ هـ', more))
      expect(shown).toContain('٢٠٢٧')
      expect(read).toContain('٢٠٢٧')
    }
  })

  it('stay when the words around them are typed again, and take a new number', async () => {
    const first = await add('العام ٢٠٢٦')
    const box = ((): [number, number, number, number] => {
      const doc = openPdf(first)
      try {
        return styledLines(doc, 0)[0]!.box
      } finally {
        free(doc)
      }
    })()
    const typed = look((await applyOperation(first, { op: 'replaceText', page: 0, box, text: 'السنة ٢٠٢٧ هـ' })).bytes)
    expect([typed.shown.includes('٢٠٢٧'), typed.read.includes('٢٠٢٧')]).toEqual([true, true])
    const other = look((await applyOperation(first, { op: 'replaceAll', find: 'العام', replace: 'السنة' })).bytes)
    expect([other.shown.includes('٢٠٢٦'), other.read.includes('٢٠٢٦')]).toEqual([true, true])
    const styled = look((await applyOperation(first, { op: 'formatText', scale: 1.5 })).bytes)
    expect([styled.shown.includes('٢٠٢٦'), styled.read.includes('٢٠٢٦')]).toEqual([true, true])
  })

  it('replace Western ones by Replace all', async () => {
    const latin = (await applyOperation(await blank(), { op: 'addText', page: 0, x: 60, y: 80, text: 'Year 2026', size: 16 })).bytes
    const r = look((await applyOperation(latin, { op: 'replaceAll', find: '2026', replace: '٢٠٢٧' })).bytes)
    expect(r.shown).toBe('Year٢٠٢٧')
    expect(r.read).toContain('Year ٢٠٢٧')
  })
})

describe('the parts of a run given to the font engine', () => {
  it('keeps words whole, sets Arabic digits one by one, and turns marks between numbers', () => {
    const parts = (text: string): string[] => visualRuns(text).flatMap((r) => shapedParts(r.text, r.rtl))
    expect(parts('Page 3 of 28')).toEqual(['Page 3 of 28'])
    expect(parts('١٢/٣')).toEqual(['١', '٢', '/', '٣'])
    // "(2) - (3)" after an Arabic word stands as "(3) - (2)": the marks between are turned round.
    expect(parts('بند (2) - (3) و').slice(1, -1).join('')).toBe('3) - (2')
  })
})
