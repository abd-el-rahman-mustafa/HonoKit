import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { degrees, PDFDocument, popGraphicsState, pushGraphicsState, setTextRenderingMode, TextRenderingMode, type PDFFont, type PDFPage } from 'pdf-lib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pdfWords } from '@engine/compare'
import { embedFace } from '@engine/fonts'
import { free, openPdf, saveBytes, type mupdf } from '@engine/mupdf'
import { visualToLogical } from '@engine/ocr/order'
import { findToRedact, type RedactPattern } from '@engine/redact'
import { drawLine, FontSet, pageFrame, placeOverlay } from '@engine/stamp'
import { extractLines, extractText, searchLines, selectText, westernDigits } from '@engine/text'
import { applyOperation } from '@ops/index'

/** Arabic-Indic and Persian numbers are read as the page shows them, in Find, Redact and copying. Synthetic files only. */

type Turn = 0 | 90 | 180 | 270

/** `text` as a person sees it, left to right: each digit placed by itself, or all in one string. */
function place(page: PDFPage, font: PDFFont, text: string, x: number, y: number, size: number, order: 'forward' | 'backward' = 'forward'): number {
  let at = x
  const letters = [...text].map((c) => {
    const letter = { c, x: at }
    at += font.widthOfTextAtSize(c, size)
    return letter
  })
  for (const l of order === 'forward' ? letters : letters.reverse()) if (l.c !== ' ') page.drawText(l.c, { x: l.x, y, size, font })
  return at
}

interface Row {
  /** What stands on the page, left to right. */
  shown: string
  /** An Arabic word at its right, the start of the line. */
  word?: string
  order?: 'forward' | 'backward'
}

async function pdfOf(rows: Row[], turn: Turn = 0): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const font = await embedFace(pdf, 'arabic')
  const page = pdf.addPage([500, 60 + rows.length * 40])
  rows.forEach((r, i) => {
    const y = page.getHeight() - 50 - i * 40
    const end = place(page, font, r.shown, 100, y, 16, r.order)
    if (r.word) page.drawText(r.word, { x: end + 5, y, size: 16, font })
  })
  page.setRotation(degrees(turn))
  return new Uint8Array(await pdf.save())
}

function reading<T>(bytes: Uint8Array, fn: (doc: ReturnType<typeof openPdf>) => T): T {
  const doc = openPdf(bytes)
  try {
    return fn(doc)
  } finally {
    free(doc)
  }
}
const textOf = (bytes: Uint8Array): string => reading(bytes, (d) => extractText(d, 0))
const found = (bytes: Uint8Array, query: string, wholeWords = false): number => reading(bytes, (d) => searchLines(extractLines(d, 0), query, 0, 500, { wholeWords }).length)
const redact = (bytes: Uint8Array, words: string[], patterns: RedactPattern[] = []): ReturnType<typeof findToRedact> => reading(bytes, (d) => findToRedact(d, { words, patterns, wholeWords: true }))

/** Found by Find and by Redact, in the digits it is written in and in Western ones. */
function expectFound(bytes: Uint8Array, number: string): void {
  for (const typed of [number, westernDigits(number)]) {
    expect(found(bytes, typed), `Find ${typed}`).toBeGreaterThan(0)
    expect(found(bytes, typed, true), `Find, whole words ${typed}`).toBeGreaterThan(0)
    expect(redact(bytes, [typed]).hits.length, `Redact ${typed}`).toBeGreaterThan(0)
  }
}

const NUMBERS = ['٢٠٢٦', '٠٥٠١٢٣٤٥٦٧', '٠٥٠ ١٢٣ ٤٥٦٧', '٠٥٠-١٢٣-٤٥٦٧', '٢٢/١٢/٢٠٢٦', '١٬٢٥٠٫٧٥', '١٠:٣٠', '۰۵۰۱۲۳۴۵۶۷', '۲۲/۱۲/۲۰۲۶']

describe('numbers in Arabic-Indic digits', () => {
  it('are read and found as the page shows them, digits placed one by one', async () => {
    for (const word of [undefined, 'هاتف']) {
      const bytes = await pdfOf(NUMBERS.map((shown) => ({ shown, ...(word ? { word } : {}) })))
      for (const n of NUMBERS) {
        expect(textOf(bytes)).toContain(n)
        expectFound(bytes, n)
      }
      expect(found(bytes, '٦٢٠٢')).toBe(0)
    }
  })

  it('whatever order the file draws the digits in', async () => {
    const bytes = await pdfOf(['٢٠٢٦', '٠٥٠١٢٣٤٥٦٧', '٠٥٠ ١٢٣ ٤٥٦٧', '٢٢/١٢/٢٠٢٦'].map((shown) => ({ shown, order: 'backward' })))
    for (const n of ['٢٠٢٦', '٠٥٠١٢٣٤٥٦٧', '٠٥٠ ١٢٣ ٤٥٦٧', '٢٢/١٢/٢٠٢٦']) expectFound(bytes, n)
  })

  it('on turned pages', async () => {
    for (const turn of [90, 180, 270] as const) {
      const bytes = await pdfOf([{ shown: '٢٠٢٦' }, { shown: '٠٥٠ ١٢٣ ٤٥٦٧', word: 'هاتف' }, { shown: '٢٢/١٢/٢٠٢٦' }], turn)
      for (const n of ['٢٠٢٦', '٠٥٠ ١٢٣ ٤٥٦٧', '٢٢/١٢/٢٠٢٦']) expectFound(bytes, n)
    }
  })

  it('with the groups of a number standing from right to left', async () => {
    // As the bidi algorithm sets them in Arabic text.
    const bytes = await pdfOf([
      { shown: '٤٥٦٧ ١٢٣ ٠٥٠', word: 'هاتف' },
      { shown: '٤٥٦٧-١٢٣-٠٤', word: 'هاتف' },
      { shown: '١-١٢٣٤٥٦٧-١٩٨٠-٧٨٤', word: 'هوية' },
      { shown: '٤٥٦٧ ١٢٣ ٥٠ ٩٧١+', word: 'هاتف' }
    ])
    for (const n of ['٠٥٠ ١٢٣ ٤٥٦٧', '٠٤-١٢٣-٤٥٦٧', '٧٨٤-١٩٨٠-١٢٣٤٥٦٧-١', '+٩٧١ ٥٠ ١٢٣ ٤٥٦٧']) expect(textOf(bytes)).toContain(n)
    expect(redact(bytes, [], ['phone']).hits.map((h) => h.text)).toEqual(['٠٥٠ ١٢٣ ٤٥٦٧', '٠٤-١٢٣-٤٥٦٧', '+٩٧١ ٥٠ ١٢٣ ٤٥٦٧'])
    expect(redact(bytes, [], ['emiratesId']).hits.map((h) => h.text)).toEqual(['٧٨٤-١٩٨٠-١٢٣٤٥٦٧-١'])
  })

  it('either way round when the page does not tell which group is first', async () => {
    const bytes = await pdfOf([{ shown: '٤١١١ ٢٢٢٢ ٣٣٣٣', word: 'رقم' }])
    expect(found(bytes, '٤١١١ ٢٢٢٢ ٣٣٣٣')).toBe(1)
    expect(found(bytes, '٣٣٣٣ ٢٢٢٢ ٤١١١')).toBe(1)
    // A number both readings hold is one hit, not three.
    expect(found(bytes, '٢٢٢٢')).toBe(1)
    expect(redact(bytes, ['2222']).hits).toHaveLength(1)
  })

  it('mixed with Western ones, on the page and in one number', async () => {
    const bytes = await pdfOf([{ shown: '0501234567', word: 'هاتف' }, { shown: '٠٥٠٧٦٥٤٣٢١', word: 'هاتف' }, { shown: '٢٠26', word: 'سنة' }])
    for (const n of ['0501234567', '٠٥٠٧٦٥٤٣٢١', '٢٠26', '٢٠٢٦']) expectFound(bytes, n)
    expect(redact(bytes, [], ['phone']).hits).toHaveLength(2)
  })

  it('and Western numbers whose groups an Arabic line displaces', async () => {
    const bytes = await pdfOf([{ shown: '4567 123 050', word: 'هاتف' }, { shown: '971501234567+', word: 'هاتف' }])
    expect(redact(bytes, [], ['phone']).hits.map((h) => h.text)).toEqual(['050 123 4567', '+971501234567'])
    // An English line is read as it stands, one way.
    const english = await PDFDocument.create()
    english.addPage([400, 100]).drawText('Years 2025 2026', { x: 40, y: 50, size: 14 })
    const plain = new Uint8Array(await english.save())
    expect(found(plain, '2025 2026')).toBe(1)
    expect(found(plain, '2026 2025')).toBe(0)
  })

  it('leaves two numbers of a table apart', async () => {
    const pdf = await PDFDocument.create()
    const font = await embedFace(pdf, 'arabic')
    const page = pdf.addPage([500, 100])
    place(page, font, '٢٠٢٥', 60, 50, 14)
    place(page, font, '٢٠٢٦', 300, 50, 14)
    const bytes = new Uint8Array(await pdf.save())
    for (const n of ['٢٠٢٥', '٢٠٢٦']) expectFound(bytes, n)
    expect(found(bytes, '٢٠٢٥ ٢٠٢٦') + found(bytes, '٢٠٢٦ ٢٠٢٥')).toBe(0)
  })

  it('gives boxes and selections over exactly the number', async () => {
    const bytes = await pdfOf([{ shown: '٢٠٢٦', word: 'سنة' }])
    const lines = reading(bytes, (d) => extractLines(d, 0))
    const digits = lines.flatMap((l) => l.glyphs).filter((g) => /[٠-٩]/.test(g.c))
    const left = Math.min(...digits.map((g) => g.box[0]))
    const right = Math.max(...digits.map((g) => g.box[2]))
    const hit = searchLines(lines, '2026', 0)[0]!
    expect(hit.boxes).toHaveLength(1)
    expect([hit.boxes[0]![0], hit.boxes[0]![2]]).toEqual([left, right])
    // Part of it: the two digits at the left.
    const part = searchLines(lines, '٢٠', 0)[0]!.boxes[0]!
    expect(part[0]).toBeCloseTo(left)
    expect(part[2]).toBeLessThan((left + right) / 2 + 2)
    const y = (digits[0]!.box[1] + digits[0]!.box[3]) / 2
    expect(selectText(lines, [left + 1, y], [right - 1, y])?.text).toBe('٢٠٢٦')
  })

  it('are highlighted whole together with the word before them', async () => {
    const pdf = await PDFDocument.create()
    const font = await embedFace(pdf, 'arabic')
    const page = pdf.addPage([400, 100])
    page.drawText('Year', { x: 60, y: 50, size: 16 })
    place(page, font, '٢٠٢٦', 100, 50, 16)
    const bytes = new Uint8Array(await pdf.save())
    const lines = reading(bytes, (d) => extractLines(d, 0))
    expect(lines).toHaveLength(1)
    const digits = lines[0]!.glyphs.filter((g) => /[٠-٩]/.test(g.c))
    const y = (digits[0]!.box[1] + digits[0]!.box[3]) / 2
    const selection = selectText(lines, [62, y], [Math.max(...digits.map((g) => g.box[2])) - 1, y])!
    expect(selection.text).toBe('Year ٢٠٢٦')
    const { bytes: marked } = await applyOperation(bytes, { op: 'markup', page: 0, markup: { kind: 'highlight', from: selection.from, to: selection.to, colour: '#ffff00' } })
    const quads = reading(marked, (d) => (d.loadPage(0) as mupdf.PDFPage).getAnnotations()[0]!.getQuadPoints())
    for (const g of digits) expect(quads.some((q) => (g.box[0] + g.box[2]) / 2 > q[0] && (g.box[0] + g.box[2]) / 2 < q[2])).toBe(true)
  })

  it('set apart for effect still read from the first digit', async () => {
    const bytes = await pdfOf([{ shown: '٢ ٠ ٢ ٦', word: 'سنة' }])
    expect(textOf(bytes)).toContain('٢ ٠ ٢ ٦')
  })

  it('compare alike however the file draws them', async () => {
    const words = async (order: 'forward' | 'backward'): Promise<string[]> => reading(await pdfOf([{ shown: '١٢٣٤٥', order }]), (d) => pdfWords(d).map((w) => w.text))
    expect(await words('forward')).toEqual(['١٢٣٤٥'])
    expect(await words('backward')).toEqual(['١٢٣٤٥'])
  })

  it('drawn the wrong way round are read as they look', async () => {
    // Page numbers written before the drawing was corrected: page ١٢ shows ٢١.
    const pdf = await PDFDocument.create()
    const font = await embedFace(pdf, 'arabic')
    pdf.addPage([300, 100]).drawText('١٢', { x: 40, y: 50, size: 16, font })
    const bytes = new Uint8Array(await pdf.save())
    const shown = reading(bytes, (d) => extractLines(d, 0)[0]!.glyphs.slice().sort((a, b) => a.box[0] - b.box[0]).map((g) => g.c).join(''))
    expect(textOf(bytes).trim()).toBe(shown)
  })
})

describe('redacting Arabic-Indic numbers', () => {
  it('takes them out of the saved file', async () => {
    const rows: Row[] = [{ shown: '٠٥٠١٢٣٤٥٦٧', word: 'هاتف' }, { shown: '٤٥٦٧ ١٢٣ ٠٥٥', word: 'هاتف' }, { shown: '٢٢/١٢/٢٠٢٦', word: 'تاريخ' }, { shown: '٩٨٧٦', word: 'مرجع' }]
    for (const turn of [0, 90] as const) {
      const bytes = await pdfOf(rows, turn)
      const { hits } = redact(bytes, [], ['phone', 'date'])
      expect(hits.map((h) => h.text)).toEqual(['٠٥٠١٢٣٤٥٦٧', '٠٥٥ ١٢٣ ٤٥٦٧', '٢٢/١٢/٢٠٢٦'])
      const marked = await applyOperation(bytes, { op: 'redactMark', marks: hits.flatMap((h) => h.boxes.map((box) => ({ page: h.page, box, fit: true }))) })
      const done = await applyOperation(marked.bytes, { op: 'redactApply' })
      expect(done.note?.values?.leftover).toBe(0)
      const left = textOf(done.bytes)
      expect(left.match(/[٠-٩]/g)?.join('')).toBe('٩٨٧٦')
      expect(left).toContain('مرجع')
    }
  })
})

describe('replacing beside Arabic-Indic numbers', () => {
  it('changes the number the page shows, not the one stored that way round', async () => {
    const bytes = await pdfOf([{ shown: '١٢' }, { shown: '٢١' }].map((r) => ({ ...r })))
    const { bytes: out } = await applyOperation(bytes, { op: 'replaceAll', find: '٢١', replace: '٣٤' })
    expect(textOf(out).match(/[٠-٩]+/g)?.sort()).toEqual(['١٢', '٣٤'])
    const typed = await applyOperation(bytes, { op: 'replaceAll', find: '21', replace: '٢٢/١٢/٢٠٢٧' })
    expect(textOf(typed.bytes)).toContain('٢٢/١٢/٢٠٢٧')
  })
})

describe('numbers in a recognised scan', () => {
  /** A page with our invisible text layer, its numbers drawn as `draw` does. */
  async function layered(tag: boolean, draw: (overlay: PDFDocument, page: PDFPage) => Promise<void>): Promise<Uint8Array> {
    const blank = await PDFDocument.create()
    blank.addPage([400, 200])
    const doc = openPdf(new Uint8Array(await blank.save()))
    try {
      const overlay = await PDFDocument.create()
      const page = overlay.addPage([400, 200])
      page.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible))
      await draw(overlay, page)
      page.pushOperators(popGraphicsState())
      placeOverlay(doc, new Uint8Array(await overlay.save()), [pageFrame(doc, 0)])
      if (tag) {
        const contents = doc.findPage(0).get('Contents')
        contents.get(contents.length - 1).put('HonoOcr', true)
      }
      return saveBytes(doc)
    } finally {
      free(doc)
    }
  }

  it('are read as the scan shows them, from older layers too', async () => {
    // Up to 0.24.0 the reading gave the number backwards and the font engine turned it round again:
    // it stands where the scan shows it. Off the page's middle, where up and down differ.
    for (const tag of [true, false]) {
      const old = await layered(tag, async (overlay, page) => {
        page.drawText('٧٤٠٢', { x: 100, y: 40, size: 16, font: await embedFace(overlay, 'arabic') })
      })
      expect(textOf(old)).toContain('٢٠٤٧')
      expectFound(old, '٢٠٤٧')
      // A part of it is marked where the scan shows it: "٢٠" at the left.
      const [box] = reading(old, (d) => searchLines(extractLines(d, 0), '٢٠', 0))[0]!.boxes
      expect(box![0]).toBeCloseTo(100, 0)
      expect(box![2]).toBeLessThan(120)
    }
    const right = await layered(true, async (overlay, page) => void place(page, await embedFace(overlay, 'arabic'), '٢٠٤٧', 100, 100, 16))
    expect(textOf(right)).toContain('٢٠٤٧')
  })

  it('come out of the reading in order', () => {
    // As seen from left to right, and as read.
    const seen: Array<[string, string]> = [
      ['٢٠٤٧ فتاه', 'هاتف ٢٠٤٧'],
      ['مهرد ١٨٬٤٠٠ غلبملا', 'المبلغ ١٨٬٤٠٠ درهم'],
      ['٢٢/١٢/٢٠٢٦ خيراتلا', 'التاريخ ٢٢/١٢/٢٠٢٦'],
      ['٤٥٦٧ ١٢٣ ٠٥٠ فتاه', 'هاتف ٠٥٠ ١٢٣ ٤٥٦٧'],
      ['(3/12000)دقع', 'عقد)3/12000('],
      ['Invoice 12/2026', 'Invoice 12/2026']
    ]
    for (const [visual, read] of seen) expect(visualToLogical(visual)).toBe(read)
  })

  it('and from a layer written now', async () => {
    const bytes = await layered(true, async (overlay, page) => {
      await drawLine(new FontSet(overlay), page, 'سنة ٢٠٤٧ في ٢٢/١٢/٢٠٢٦', { x: 40, y: 100, alignX: 0, centreY: false }, { size: 14, bold: false, colour: '#000000', opacity: 1, rotation: 0 })
    })
    for (const n of ['٢٠٤٧', '٢٢/١٢/٢٠٢٦']) expectFound(bytes, n)
  })
})

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'

describe.skipIf(!existsSync(EDGE))('a page printed by a browser', () => {
  let folder = ''
  let bytes = new Uint8Array()
  beforeAll(async () => {
    // No window: its own temporary profile, away from the person's browser.
    folder = mkdtempSync(join(tmpdir(), 'numbers-'))
    const lines = [...NUMBERS, '٢٥٪', '+٩٧١٥٠١٢٣٤٥٦٧', '٧٨٤-١٩٨٠-١٢٣٤٥٦٧-١', '050 765 4321', '+971 50 765 4321']
    const html = lines.map((n) => `<p>هاتف ${n} مكتب</p>`).join('') + '<p dir="ltr">Phone ٠٥٥ ١٢٣ ٤٥٦٧ office</p><p dir="ltr">۰۵۶ ۱۲۳ ۴۵۶۷</p>'
    writeFileSync(join(folder, 'page.html'), `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><body style="font:18px Arial">${html}</body></html>`)
    execFileSync(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${join(folder, 'profile')}`, '--no-pdf-header-footer', `--print-to-pdf=${join(folder, 'page.pdf')}`, pathToFileURL(join(folder, 'page.html')).href], { stdio: 'ignore', timeout: 50_000, windowsHide: true })
    // Edge's launcher can return before the browser has written the page: wait for a complete file.
    const pdf = join(folder, 'page.pdf')
    const complete = (): boolean => existsSync(pdf) && readFileSync(pdf).subarray(-32).includes('%%EOF')
    for (let i = 0; i < 150 && !complete(); i++) await new Promise((r) => setTimeout(r, 200))
    bytes = new Uint8Array(readFileSync(pdf))
  })
  afterAll(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))

  it('gives every number, by either spelling', () => {
    for (const n of [...NUMBERS, '٢٥٪', '+٩٧١٥٠١٢٣٤٥٦٧', '٧٨٤-١٩٨٠-١٢٣٤٥٦٧-١', '٠٥٥ ١٢٣ ٤٥٦٧', '۰۵۶ ۱۲۳ ۴۵۶۷']) {
      expect(textOf(bytes)).toContain(n)
      expectFound(bytes, n)
    }
    for (const n of ['050 765 4321', '+971 50 765 4321']) expectFound(bytes, n)
  })

  it('and loses them when redacted', async () => {
    const { hits } = redact(bytes, [], ['phone', 'date', 'emiratesId'])
    const marked = await applyOperation(bytes, { op: 'redactMark', marks: hits.flatMap((h) => h.boxes.map((box) => ({ page: h.page, box, fit: true }))) })
    const done = await applyOperation(marked.bytes, { op: 'redactApply' })
    const left = westernDigits(textOf(done.bytes)).replace(/\D+/g, ' ').trim().split(' ').sort()
    // The year alone, the amount, the time and the percentage were not asked for.
    expect(left).toEqual(['1', '10', '2026', '25', '250', '30', '75'])
    for (const n of ['0501234567', '050 123 4567', '22/12/2026', '784-1980-1234567-1']) expect(found(done.bytes, n)).toBe(0)
  })
})
