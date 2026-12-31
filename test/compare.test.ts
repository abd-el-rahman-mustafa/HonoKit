import { describe, expect, it } from 'vitest'
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib'
import sharp from 'sharp'
import type { CompareSide } from '@shared/ipc'
import { comparisonVerdict } from '@shared/comparison'
import { diffWords, pdfWords, picturePages, textWords, type CompareOptions } from '@engine/compare'
import { free, openPdf, type PdfDoc } from '@engine/mupdf'

const OPTIONS: CompareOptions = { ignoreMarks: true, ignorePunctuation: false, sameDigits: true }

describe('compare', () => {
  it('finds an added, a removed and a changed word in texts', () => {
    const a = textWords('The total is 1,000 AED for the first quarter')
    const b = textWords('The final total is 1,200 AED for the quarter')
    const changes = diffWords(a, b, OPTIONS)
    const described = changes.map((c) => `${c.kind}:${a.slice(...c.a).map((w) => w.text).join(' ')}>${b.slice(...c.b).map((w) => w.text).join(' ')}`)
    expect(described).toEqual(['insert:>final', 'replace:1,000>1,200', 'delete:first>'])
  })

  it('ignores vowel marks, tatweel and digit shapes when asked', () => {
    const a = textWords('بلغ المجموع ١٢٣ درهمًا')
    const b = textWords('بلغ المجمـوع 123 درهما')
    expect(diffWords(a, b, OPTIONS)).toEqual([])
    expect(diffWords(a, b, { ignoreMarks: false, ignorePunctuation: false, sameDigits: false }).length).toBeGreaterThan(0)
  })

  it('keeps a moved paragraph readable and handles long texts quickly', () => {
    const para = (n: number): string => Array.from({ length: 60 }, (_, i) => `word${n}_${i}`).join(' ')
    const a = Array.from({ length: 300 }, (_, n) => para(n)).join('\n')
    const bParas = Array.from({ length: 300 }, (_, n) => para(n))
    bParas[150] = bParas[150]!.replace('word150_7', 'changed')
    const started = Date.now()
    const changes = diffWords(textWords(a), textWords(bParas.join('\n')), OPTIONS)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(changes).toHaveLength(1)
    expect(changes[0]!.kind).toBe('replace')
  })

  it('gives each PDF word its page and box', async () => {
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([400, 300]).drawText('Hello brave world', { x: 40, y: 200, size: 20, font })
    pdf.addPage([400, 300]).drawText('Second page', { x: 40, y: 200, size: 20, font })
    const doc = openPdf(new Uint8Array(await pdf.save()))
    try {
      const words = pdfWords(doc)
      expect(words.map((w) => w.text)).toEqual(['Hello', 'brave', 'world', 'Second', 'page'])
      expect(words[3]!.page).toBe(1)
      expect(words[1]!.box![0]).toBeGreaterThan(words[0]!.box![2] - 1)
    } finally {
      free(doc)
    }
  })
})

describe('compare reading order', () => {
  it('reads a heading drawn last (an edit) where it is on the page', async () => {
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    const page = pdf.addPage([400, 300])
    page.drawText('Body line one', { x: 40, y: 200, size: 12, font })
    page.drawText('Body line two', { x: 40, y: 180, size: 12, font })
    // Drawn after the body, but above it on the page.
    page.drawText('Title', { x: 40, y: 260, size: 20, font })
    const doc = openPdf(new Uint8Array(await pdf.save()))
    try {
      const a = pdfWords(doc)
      expect(a.map((w) => w.text).join(' ')).toBe('Title Body line one Body line two')
      expect(diffWords(a, textWords('Title\nBody line one\nBody line 2'), OPTIONS)).toHaveLength(1)
    } finally {
      free(doc)
    }
  })
})

describe('pages that are pictures (§160)', () => {
  const size: [number, number] = [400, 300]
  /** One page per entry: a square drawn at `square`, a scan over the whole page, some text, or nothing. */
  async function pages(...list: Array<{ sheet?: boolean; square?: number; scan?: string; text?: string }>): Promise<PdfDoc> {
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const { sheet, square, scan, text } of list) {
      const page = pdf.addPage(size)
      if (sheet) page.drawRectangle({ x: 0, y: 0, width: size[0], height: size[1], color: rgb(1, 1, 1) })
      if (square !== undefined) page.drawRectangle({ x: square, y: 100, width: 60, height: 60, color: rgb(0, 0, 0) })
      if (scan) page.drawImage(await pdf.embedPng(await sharp({ create: { width: 40, height: 30, channels: 3, background: scan } }).png().toBuffer()), { x: 0, y: 0, width: size[0], height: size[1] })
      if (text) page.drawText(text, { x: 40, y: 250, size: 12, font })
    }
    return openPdf(new Uint8Array(await pdf.save()))
  }
  const pictured = async (...list: Parameters<typeof pages>): Promise<number[]> => {
    const doc = await pages(...list)
    try {
      return picturePages(doc)
    } finally {
      free(doc)
    }
  }

  it('are found: a scan, one with a page number on it, and drawings; not text or an empty page', async () => {
    expect(await pictured({ scan: '#d0d0d0' }, { scan: '#eeeeee', text: '- 2 -' }, { square: 50 })).toEqual([0, 1, 2])
    expect(await pictured({ text: 'Short title' }, {}, { sheet: true }, { square: 50, text: 'Chapter 1' }, { scan: '#ffffff', text: 'A page of a searchable scan with enough words on it' })).toEqual([])
  })

  it('are never called the same', async () => {
    const side = (words: string, pictures?: number[]): CompareSide => ({ kind: 'pdf', name: 'x', words: textWords(words), ...(pictures ? { pictures } : {}) })
    const verdict = (a: CompareSide, b: CompareSide): string => comparisonVerdict({ a, b, changes: diffWords(a.words, b.words, OPTIONS) })
    expect(verdict(side('', [0]), side('', [0]))).toBe('none')
    expect(verdict(side('one two', [1]), side('one two', []))).toBe('text')
    expect(verdict(side('one two', []), side('one two'))).toBe('same')
    expect(verdict(side('one two', [1]), side('one three'))).toBe('changes')
    expect(verdict(side('one two'), side('', [0]))).toBe('changes')
  })
})
