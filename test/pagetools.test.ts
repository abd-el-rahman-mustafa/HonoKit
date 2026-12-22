import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { toArabicIndic, toLatinDigits } from '@engine/bidi'
import { free, openPdf } from '@engine/mupdf'
import { renderPage } from '@engine/render'
import { protectPdf } from '@engine/security'
import { extractLines, extractText } from '@engine/text'
import { applyOperation } from '@ops/index'
import type { OpInput } from '@shared/ops'
import { Sessions } from '../src/worker/sessions'
import { makeLatinPdf } from './fixtures'

let dir: string
let sessions: Sessions

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'powerpdf-test-'))
  sessions = new Sessions()
})
afterEach(() => {
  sessions.closeAll()
  rmSync(dir, { recursive: true, force: true })
})

async function file(name: string, bytes: Uint8Array | Promise<Uint8Array>): Promise<string> {
  const path = join(dir, name)
  writeFileSync(path, await bytes)
  return path
}

const read = (path: string): Uint8Array => new Uint8Array(readFileSync(path))

function textOf(bytes: Uint8Array, page = 0, password?: string): string {
  const doc = openPdf(bytes, password)
  try {
    return extractText(doc, page)
  } finally {
    free(doc)
  }
}

describe('extracting pages of a protected file', () => {
  const locked = async (): Promise<string> =>
    file('locked.pdf', protectPdf(await makeLatinPdf(4), { userPassword: 'open-me', ownerPassword: 'owner', allowPrint: true, allowCopy: false, allowModify: false, allowAnnotate: false }))

  it('gives a new document that keeps the protection', async () => {
    const doc = await sessions.openFile(await locked(), 'open-me')
    const part = sessions.extract(doc.id, [2, 0])
    expect(part).toMatchObject({ path: null, dirty: true, hasOpenPassword: true })
    expect(part.pages).toHaveLength(2)
    expect(part.rights).toMatchObject({ encrypted: true, full: false, copy: false, edit: false })
    const target = join(dir, 'part.pdf')
    await sessions.save(part.id, target)
    expect(() => openPdf(read(target))).toThrowError(expect.objectContaining({ code: 'password-required' }))
    expect(textOf(read(target), 0, 'open-me')).toContain('Marker3')
    // The permissions password of the original lifts the copy's restrictions too.
    expect(sessions.authorize(part.id, 'owner').rights.full).toBe(true)
  })

  it('works on a document protected in this session and not saved yet', async () => {
    const doc = await sessions.openFile(await file('plain.pdf', makeLatinPdf(3)))
    await sessions.apply(doc.id, { op: 'protect', userPassword: 'open-me' })
    const part = sessions.extract(doc.id, [1])
    expect(part).toMatchObject({ hasOpenPassword: true })
    await sessions.save(part.id, join(dir, 'part.pdf'))
    expect(textOf(read(join(dir, 'part.pdf')), 0, 'open-me')).toContain('Marker2')
  })
})

describe('files written into a folder never replace others', () => {
  it('split takes a free name, also for a range given twice', async () => {
    const doc = await sessions.openFile(await file('report.pdf', makeLatinPdf(4)))
    const out = join(dir, 'out')
    mkdirSync(out)
    writeFileSync(join(out, 'report - 1-2.pdf'), 'mine')
    const files = await sessions.split(doc.id, [[0, 1], [2, 2], [2, 2], [0, 1]], out)
    expect(files.map((f) => basename(f))).toEqual(['report - 1-2 (2).pdf', 'report - 3.pdf', 'report - 3 (2).pdf', 'report - 1-2 (3).pdf'])
    expect(readFileSync(join(out, 'report - 1-2.pdf'), 'utf8')).toBe('mine')
    expect(readdirSync(out)).toHaveLength(5)
    expect(textOf(read(files[2]!))).toContain('Marker3')
  })

  it('page pictures take a free name', async () => {
    const doc = await sessions.openFile(await file('report.pdf', makeLatinPdf(2)))
    const out = join(dir, 'out')
    mkdirSync(out)
    writeFileSync(join(out, 'report - 1.png'), 'mine')
    const files = await sessions.exportImages(doc.id, [0, 1, 1], 'png', 36, out)
    expect(files.map((f) => basename(f))).toEqual(['report - 1 (2).png', 'report - 2.png', 'report - 2 (2).png'])
    expect(readFileSync(join(out, 'report - 1.png'), 'utf8')).toBe('mine')
  })
})

describe('the live preview shows what Apply gives', () => {
  const middle = [2, 3, 4, 5, 6]
  const ops: Array<[string, OpInput]> = [
    ['page numbers on every page', { op: 'pageNumbers', template: 'No {n} of {N}', size: 30, colour: '#000000' }],
    ['page numbers on a range', { op: 'pageNumbers', template: 'No {n} of {N}', size: 30, colour: '#000000', pages: middle, startAt: 20 }],
    ['header and footer on every page', { op: 'headerFooter', slots: { topLeft: '{n} / {N}', bottomCenter: '{file}' }, size: 30, colour: '#000000', file: 'report' }],
    ['header and footer on a range', { op: 'headerFooter', slots: { bottomCenter: '{n} / {N}' }, size: 30, colour: '#000000', pages: [6, 4, 2], startAt: 1 }],
    ['a watermark on a range', { op: 'watermark', text: 'DRAFT', opacity: 1, pages: middle }],
    ['a turn on a range', { op: 'rotate', angle: 90, pages: middle }],
    ['a crop on a range', { op: 'crop', margins: { left: 30, top: 60, right: 20, bottom: 10 }, pages: middle }]
  ]
  it.each(ops)('%s', async (_name, op) => {
    const bytes = await makeLatinPdf(10)
    const doc = await sessions.openFile(await file('a.pdf', bytes))
    const applied = openPdf((await applyOperation(bytes, op)).bytes)
    // Outside the range, its first page, inside it, and after it.
    try {
      for (const page of [0, 2, 4, 9]) {
        const seen = await sessions.preview(doc.id, op, page, 1)
        const real = renderPage(applied, page, { scale: 1, format: 'jpeg', quality: 85 })
        expect([seen.width, seen.height]).toEqual([real.width, real.height])
        expect(Buffer.compare(Buffer.from(seen.data), Buffer.from(real.data)), `page ${page + 1}`).toBe(0)
      }
    } finally {
      free(applied)
    }
    expect(sessions.info(doc.id)).toMatchObject({ dirty: false, canUndo: false })
  })

  it('stamps only the page shown, so a long file stays quick', async () => {
    const { bytes } = await applyOperation(await makeLatinPdf(5), { op: 'pageNumbers', template: 'No {n} of {N}' }, { only: 3 })
    expect(textOf(bytes, 3)).toContain('No 4 of 5')
    for (const page of [0, 1, 2, 4]) expect(textOf(bytes, page)).not.toContain('No ')
  })
})

/**
 * The bottom line of page 1 as it shows, left to right, Arabic digits as Western ones. By the
 * letters' places: MuPDF hands Arabic digits back in the opposite order, whatever the page shows.
 */
function shown(bytes: Uint8Array): string {
  const doc = openPdf(bytes)
  try {
    const glyphs = extractLines(doc, 0).flatMap((l) => l.glyphs).filter((g) => g.box[1] > 500 && g.c.trim())
    return glyphs.sort((a, b) => a.box[0] - b.box[0]).map((g) => g.c).join('')
  } finally {
    free(doc)
  }
}

describe('digits in page numbers, headers and footers', () => {
  const footer = async (text: string, digits: 'latin' | 'arabic-indic', date = ''): Promise<string> =>
    shown((await applyOperation(await makeLatinPdf(1), { op: 'headerFooter', slots: { bottomLeft: text }, digits, date, file: 'report 7', startAt: 12 })).bytes)

  it('writes the date with the chosen digits, and leaves the file name alone', async () => {
    const arabic = await footer('{date}', 'arabic-indic', '22 December 2026')
    expect(arabic).toBe(`${toArabicIndic('22')}December${toArabicIndic('2026')}`)
    expect(await footer('{date}', 'latin', `${toArabicIndic('22')} December ${toArabicIndic('2026')}`)).toBe('22December2026')
    expect(await footer('{date}', 'latin', '22 December 2026')).toBe('22December2026')
    expect(await footer('{file}', 'arabic-indic')).toBe('report7')
  })

  it('runs an Arabic date from the right, each number the right way round', async () => {
    const date = await footer('{date}', 'arabic-indic', '22 ديسمبر 2026')
    expect(date.startsWith(toArabicIndic('2026'))).toBe(true)
    expect(date.endsWith(toArabicIndic('22'))).toBe(true)
  })

  it('draws Arabic numbers of two digits and more the right way round', async () => {
    const number = async (template: string): Promise<string> => toLatinDigits(shown((await applyOperation(await makeLatinPdf(1), { op: 'pageNumbers', template, startAt: 12, digits: 'arabic-indic' })).bytes))
    expect(await number('{n}')).toBe('12')
    expect(await number('Page {n}')).toBe('Page12')
    expect(await number('{n} of {N} pages')).toBe('12of12pages')
    expect(await number('صفحة {n}')).toMatch(/^12/)
  })
})

describe('text recognition', () => {
  it('writes the Arabic numbers of a scanned line so that they read back right', async () => {
    const line = `هاتف ${toArabicIndic('2047')}`
    const source = openPdf((await applyOperation(await makeLatinPdf(1), { op: 'headerFooter', slots: { bottomRight: line }, size: 20, colour: '#000000' })).bytes)
    const picture = renderPage(source, 0, { scale: 4, format: 'png' }).data
    free(source)
    const scan = await PDFDocument.create()
    scan.addPage([400, 600]).drawImage(await scan.embedPng(picture), { x: 0, y: 0, width: 400, height: 600 })
    const { bytes } = await applyOperation(new Uint8Array(await scan.save()), { op: 'ocr' })
    expect(textOf(bytes)).toContain(line)
  }, 60_000)
})
