import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BatchStep } from '@shared/ipc'
import { free, needsOpenPassword, openPdf, rightsOf } from '@engine/mupdf'
import { extractText } from '@engine/text'
import { runBatch } from '../src/worker/batch'
import { hasKey, translate, type Key } from '../src/renderer/src/i18n'
import { makeLatinPdf, makeRestrictedPdf } from './fixtures'

const folder = (): string => mkdtempSync(join(tmpdir(), 'hono-batch-'))
const protect: BatchStep = { kind: 'protect', password: 'open me' }
const watermark: BatchStep = { kind: 'watermark', text: 'DRAFT' }
const compress: BatchStep = { kind: 'compress', level: 'low' }

async function one(steps: BatchStep[], pages = 2) {
  const dir = folder()
  const input = join(dir, 'a.pdf')
  writeFileSync(input, await makeLatinPdf(pages))
  const [r] = await runBatch([input], steps, { folder: null, suffix: '-done' }, () => undefined)
  return r!
}

/** Opens only with the password, stays restricted for whoever has just that one, and gives page 1's text. */
function locked(path: string, password = 'open me'): string {
  const bytes = new Uint8Array(readFileSync(path))
  expect(() => openPdf(bytes)).toThrow(/protected by a password/)
  const doc = openPdf(bytes, password)
  try {
    expect(needsOpenPassword(doc)).toBe(true)
    const rights = rightsOf(doc)
    expect(rights.encrypted).toBe(true)
    expect(rights.edit).toBe(false)
    expect(rights.copy).toBe(true)
    return extractText(doc, 0)
  } finally {
    free(doc)
  }
}

describe('batch: Protect', () => {
  it('works alone', async () => {
    const r = await one([protect])
    expect(r.error).toBeUndefined()
    locked(r.output!)
  })

  it('works last, after other steps', async () => {
    const r = await one([watermark, compress, protect])
    expect(r.error).toBeUndefined()
    expect(locked(r.output!)).toContain('DRAFT')
  })

  it('works with every kind of step after it, and the result stays protected', async () => {
    const r = await one([protect, watermark, { kind: 'pageNumbers', template: 'Page {n} of {N}' }, { kind: 'rotate', angle: 90 }, { kind: 'ocr', language: 'auto' }, compress])
    expect(r.error).toBeUndefined()
    const text = locked(r.output!)
    expect(text).toContain('DRAFT')
    expect(text).toContain('Page 1 of 2')
  })

  it('a second Protect replaces the first password', async () => {
    const r = await one([protect, { kind: 'protect', password: 'second' }])
    expect(r.error).toBeUndefined()
    locked(r.output!, 'second')
  })

  it('works before Convert, in every format', async () => {
    for (const format of ['docx', 'xlsx', 'pptx', 'md', 'txt'] as const) {
      const r = await one([protect, watermark, { kind: 'convert', format }])
      expect(r.error).toBeUndefined()
      expect(r.output!.endsWith(`.${format}`)).toBe(true)
      // The same words as without Protect.
      if (format === 'txt') expect(readFileSync(r.output!, 'utf8')).toBe(readFileSync((await one([watermark, { kind: 'convert', format }])).output!, 'utf8'))
    }
  })
})

describe('batch: why a file failed, in the interface language', () => {
  /** What the list shows: the key's own sentence, or the code's. */
  const sentence = (language: 'en' | 'ar', error: { code: string; key?: string; values?: Record<string, string | number>; message: string }): string =>
    translate(language, (error.key && hasKey(error.key) ? error.key : `error.${error.code}`) as Key, error.key ? error.values : { message: error.message })

  it('gives a code or key the app has its own words for, never only an English sentence', async () => {
    const dir = folder()
    const write = (name: string, bytes: Uint8Array | string): string => {
      const path = join(dir, name)
      writeFileSync(path, bytes)
      return path
    }
    const needsPassword = (await one([protect])).output!
    const cases: Array<[string, BatchStep[], string]> = [
      [needsPassword, [compress], 'error.password-required'],
      [write('bad.pdf', 'not a pdf'), [compress], 'error.corrupt'],
      [join(dir, 'gone.pdf'), [compress], 'error.io'],
      [write('noedit.pdf', await makeRestrictedPdf(1)), [compress], 'error.restricted'],
      [write('nocopy.pdf', await makeRestrictedPdf(1, { copy: false })), [{ kind: 'convert', format: 'txt' }], 'error.noCopy'],
      [write('good.pdf', await makeLatinPdf(1)), [{ kind: 'protect', password: 'a,b' }], 'passwordComma'],
      [write('good2.pdf', await makeLatinPdf(1)), [{ kind: 'protect', password: 'كلمة'.repeat(20) }], 'error.passwordTooLong'],
      [write('good3.pdf', await makeLatinPdf(1)), [{ kind: 'protect', password: String.fromCodePoint(0xad) }], 'error.passwordUnusable'],
      [write('empty.pdf', await blankPdf()), [{ kind: 'convert', format: 'docx' }], 'error.nothingToConvert']
    ]
    for (const [file, steps, key] of cases) {
      const [r] = await runBatch([file], steps, { folder: join(dir, 'out'), suffix: '' }, () => undefined)
      expect(r!.output).toBeUndefined()
      const error = r!.error!
      expect(error.key ?? `error.${error.code}`).toBe(key)
      expect(sentence('en', error)).toBe(translate('en', key as Key))
      expect(sentence('ar', error)).toBe(translate('ar', key as Key))
      expect(sentence('ar', error).replace(/PDF|OCR/g, '')).not.toMatch(/[A-Za-z]/)
    }
  })
})

async function blankPdf(): Promise<Uint8Array> {
  const { PDFDocument } = await import('pdf-lib')
  const doc = await PDFDocument.create()
  doc.addPage([300, 300])
  return new Uint8Array(await doc.save())
}

describe('batch: Stop', () => {
  const files = async (count: number): Promise<string[]> => {
    const dir = folder()
    const bytes = await makeLatinPdf(1)
    return Array.from({ length: count }, (_, i) => {
      const path = join(dir, `f${i + 1}.pdf`)
      writeFileSync(path, bytes)
      return path
    })
  }

  it('ends after the file in hand, keeps what is finished and lists nothing else', async () => {
    const list = await files(5)
    const controller = new AbortController()
    // Asked for the way the window's message arrives: on a later turn of the event loop, during file 2.
    const results = await runBatch(list, [compress], { folder: null, suffix: '-done' }, (f) => { if (f === 1 / 5) setImmediate(() => controller.abort()) }, controller.signal)
    expect(results.length).toBeGreaterThanOrEqual(1)
    expect(results.length).toBeLessThan(3)
    expect(results.every((r) => r.output && existsSync(r.output))).toBe(true)
    for (const f of list.slice(results.length)) expect(existsSync(f.replace('.pdf', '-done.pdf'))).toBe(false)
  })

  it('stops inside Recognize text, leaving nothing of that file', async () => {
    const dir = folder()
    const input = join(dir, 'scan.pdf')
    writeFileSync(input, await scanPdf(3))
    const controller = new AbortController()
    const started = Date.now()
    let asked = 0
    setTimeout(() => { asked = Date.now(); controller.abort() }, 1500)
    const results = await runBatch([input], [{ kind: 'ocr', language: 'en' }], { folder: null, suffix: '-done' }, () => undefined, controller.signal)
    expect(asked).toBeGreaterThan(started)
    expect(results).toEqual([])
    expect(existsSync(join(dir, 'scan-done.pdf'))).toBe(false)
  }, 120_000)

  it('stopped before it starts, does nothing', async () => {
    const list = await files(2)
    const results = await runBatch(list, [compress], { folder: null, suffix: '-done' }, () => undefined, AbortSignal.abort())
    expect(results).toEqual([])
  })
})

/** Pages that are pictures of many lines of text, with no text layer: slow enough to stop in the middle. */
async function scanPdf(pages: number): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts } = await import('pdf-lib')
  const { mupdf } = await import('@engine/mupdf')
  const src = await PDFDocument.create()
  const font = await src.embedFont(StandardFonts.Helvetica)
  const page = src.addPage([595, 842])
  for (let i = 0; i < 45; i++) page.drawText(`Line ${i + 1}: total amount due ${1250 + i} for the invoice number ${2045 + i}`, { x: 40, y: 800 - i * 17, size: 12, font })
  const rendered = openPdf(new Uint8Array(await src.save()))
  const pix = rendered.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true)
  const png = pix.asPNG()
  free(pix, rendered)
  const scan = await PDFDocument.create()
  const image = await scan.embedPng(png)
  for (let i = 0; i < pages; i++) scan.addPage([595, 842]).drawImage(image, { x: 0, y: 0, width: 595, height: 842 })
  return new Uint8Array(await scan.save())
}
