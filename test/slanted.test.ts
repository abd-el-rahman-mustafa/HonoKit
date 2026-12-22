import { degrees, PDFDocument, rgb, StandardFonts } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import { pageParagraphs } from '@engine/edit'
import { free, mupdf, newPdf, openPdf, saveBytes } from '@engine/mupdf'
import { paragraphs, styledLines } from '@engine/paragraphs'
import { applyOperation } from '@ops/index'
import { translate } from '../src/renderer/src/i18n'

/** A watermark across the page stays whole, in its place behind or in front, when the text it crosses is changed. */

type Box = [number, number, number, number]
const LINES = 22
const EDITED = [12, 13, 14, 15, 16]
const RED = rgb(0.8, 0.3, 0.3)

/** 22 lines and a slanted watermark, drawn by a common library. */
async function page(options: { front: boolean; opacity?: number; form?: 'mark' | 'page' }): Promise<Uint8Array> {
  const draw = async (doc: PDFDocument, what: { text: boolean; mark: boolean }) => {
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const p = doc.addPage([595, 842])
    const text = (): void => {
      for (let i = 0; i < LINES; i++) p.drawText(`Line ${i + 1}: plain words of a report, total ${1000 + i}.`, { x: 60, y: 700 - i * 22, size: 11, font })
    }
    const mark = (): void => p.drawText('CONFIDENTIAL 2026', { x: 80, y: 200, size: 48, font, rotate: degrees(45), color: RED, opacity: options.opacity ?? 0.3 })
    if (what.text && options.front) text()
    if (what.mark) mark()
    if (what.text && !options.front) text()
    return p
  }
  const doc = await PDFDocument.create()
  if (!options.form) await draw(doc, { text: true, mark: true })
  else {
    const source = await PDFDocument.create()
    await draw(source, { text: options.form === 'page', mark: true })
    const [form] = await doc.embedPdf(await source.save())
    if (options.form === 'page') doc.addPage([595, 842]).drawPage(form!)
    else if (options.front) (await draw(doc, { text: true, mark: false })).drawPage(form!)
    else {
      const p = doc.addPage([595, 842])
      p.drawPage(form!)
      const font = await doc.embedFont(StandardFonts.Helvetica)
      for (let i = 0; i < LINES; i++) p.drawText(`Line ${i + 1}: plain words of a report, total ${1000 + i}.`, { x: 60, y: 700 - i * 22, size: 11, font })
    }
  }
  return doc.save()
}

/** A page whose content is written by hand. */
function raw(content: string, turn = 0): Uint8Array {
  const doc = newPdf()
  try {
    const fonts = doc.newDictionary()
    fonts.put('F1', doc.addSimpleFont(new mupdf.Font('Helvetica')))
    const resources = doc.newDictionary()
    resources.put('Font', fonts)
    doc.insertPage(-1, doc.addPage(turn ? [0, 0, 842, 595] : [0, 0, 595, 842], turn as 0 | 90, resources, content))
    return saveBytes(doc)
  } finally {
    free(doc)
  }
}
const lines = Array.from({ length: LINES }, (_, i) => `1 0 0 1 60 ${700 - i * 22} Tm (Line ${i + 1}: plain words of a report, total ${1000 + i}.) Tj`).join('\n')
const MARK = '0.70711 0.70711 -0.70711 0.70711 80 200 Tm (CONFIDENTIAL 2026) Tj'

interface Drawn {
  slanted: string[]
  level: string[]
  boxes: Box[]
  px: Uint8ClampedArray
  width: number
}

function drawn(bytes: Uint8Array, index = 0): Drawn {
  const doc = openPdf(bytes)
  const p = doc.loadPage(index)
  const pix = p.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false)
  try {
    const all = styledLines(doc, index)
    return {
      slanted: all.filter((l) => !l.horizontal).map((l) => l.text),
      level: all.filter((l) => l.horizontal).map((l) => l.text),
      boxes: all.filter((l) => l.horizontal).map((l) => l.box),
      px: new Uint8ClampedArray(pix.getPixels()),
      width: pix.getWidth()
    }
  } finally {
    free(pix, p, doc)
  }
}

/** Pixels that differ away from the level text of both; and how many coloured ones were compared. */
function compared(a: Drawn, b: Drawn): { different: number; coloured: number } {
  const boxes = [...a.boxes, ...b.boxes].map((x) => [x[0] * 2 - 3, x[1] * 2 - 3, x[2] * 2 + 3, x[3] * 2 + 3])
  let different = 0
  let coloured = 0
  for (let i = 0; i < a.px.length; i += 3) {
    const x = (i / 3) % a.width
    const y = Math.floor(i / 3 / a.width)
    if (boxes.some((o) => x >= o[0]! && x <= o[2]! && y >= o[1]! && y <= o[3]!)) continue
    if (a.px[i]! - a.px[i + 1]! > 20) coloured++
    if ([0, 1, 2].some((k) => Math.abs(a.px[i + k]! - b.px[i + k]!) > 6)) different++
  }
  return { different, coloured }
}

/** Of the pixels inside the solid watermark's strokes (not at their edges), how many no longer show it. */
function covered(a: Drawn, b: Drawn): number {
  const solid = (d: Drawn, i: number): boolean => Math.abs(d.px[i]! - 204) < 4 && Math.abs(d.px[i + 1]! - 77) < 4 && Math.abs(d.px[i + 2]! - 77) < 4
  let n = 0
  const inner = (i: number): boolean => [0, -3, 3, -3 * a.width, 3 * a.width].every((d) => solid(a, i + d))
  for (let i = 0; i < a.px.length; i += 3) if (inner(i) && !solid(b, i)) n++
  return n
}

/** Changes one line. */
async function editLine(bytes: Uint8Array, line: number, text?: string) {
  const doc = openPdf(bytes)
  const all = pageParagraphs(doc, 0)
  free(doc)
  const p = all.find((x) => x.text.startsWith(`Line ${line}:`))!
  return applyOperation(bytes, { op: 'replaceText', page: 0, box: p.box, text: text ?? p.text.replace('plain', 'other') })
}

const tools: Array<{ name: string; run: (b: Uint8Array) => Promise<{ bytes: Uint8Array }>; check: (d: Drawn) => void }> = [
  {
    name: 'Edit text',
    // Lines the watermark's letters cross, and one that runs between two of them.
    run: async (b) => {
      let bytes = b
      for (const n of EDITED) bytes = (await editLine(bytes, n)).bytes
      return { bytes }
    },
    check: (d) => {
      expect(d.level.filter((t) => t.includes('other words')).sort()).toEqual(EDITED.map((n) => `Line ${n}: other words of a report, total ${999 + n}.`))
      expect(d.level.filter((t) => t.includes('plain words'))).toHaveLength(LINES - EDITED.length)
    }
  },
  {
    name: 'Format all text',
    run: (b) => applyOperation(b, { op: 'formatText', scale: 1.2 }),
    check: (d) => expect(d.level.filter((t) => /^Line \d+: plain words of a report, total \d+\.$/.test(t))).toHaveLength(LINES)
  },
  {
    name: 'Replace all',
    run: (b) => applyOperation(b, { op: 'replaceAll', find: 'total', replace: 'sum', matchCase: false, wholeWords: false }),
    check: (d) => expect(d.level.filter((t) => /^Line \d+: plain words of a report, sum \d+\.$/.test(t))).toHaveLength(LINES)
  }
]

const pages: Array<{ name: string; make: () => Promise<Uint8Array> | Uint8Array; mark?: string }> = [
  { name: 'behind the text', make: () => page({ front: false }) },
  { name: 'in front of the text', make: () => page({ front: true }) },
  { name: 'in front, in a form of its own', make: () => page({ front: true, form: 'mark' }) },
  { name: 'behind, in a form of its own', make: () => page({ front: false, form: 'mark' }) },
  { name: 'in front, in one form with the text', make: () => page({ front: true, form: 'page' }) },
  { name: 'behind, in one form with the text', make: () => page({ front: false, form: 'page' }) },
  { name: 'on a turned page', make: () => raw(`q 0 1 -1 0 842 0 cm BT /F1 11 Tf ${lines} ET BT 0.8 0.3 0.3 rg /F1 48 Tf ${MARK} ET Q`, 90) },
  { name: 'in one block with the text, after it', make: () => raw(`BT /F1 11 Tf ${lines} 0.8 0.3 0.3 rg /F1 48 Tf ${MARK} ET`) },
  { name: 'in one block with the text, before it', make: () => raw(`BT 0.8 0.3 0.3 rg /F1 48 Tf ${MARK} 0 g /F1 11 Tf ${lines} ET`) },
  { name: 'turned by the page scale, and cropped', make: () => raw(`BT /F1 11 Tf ${lines} ET q 70 190 500 500 re W n 0.8 0.3 0.3 rg 1.41421 1.41421 -1.41421 1.41421 80 200 cm BT /F1 24 Tf 0 0 Td (CONFIDENTIAL) Tj ( 2026) Tj ET Q`) }
]

describe('a slanted watermark stays whole', () => {
  for (const p of pages) {
    for (const tool of tools) {
      it(`${tool.name}: ${p.name}`, async () => {
        const bytes = await p.make()
        const before = drawn(bytes)
        expect(before.slanted.join(' ')).toContain('CONFIDENTIAL 2026')
        const after = drawn((await tool.run(bytes)).bytes)
        tool.check(after)
        expect(after.slanted).toEqual(before.slanted)
        const { different, coloured } = compared(before, after)
        expect(coloured).toBeGreaterThan(3000)
        expect(different).toBe(0)
      })
    }
  }

  for (const tool of tools) {
    it(`${tool.name}: an Arabic watermark made in the app`, async () => {
      const plain = raw(`BT /F1 11 Tf ${lines} ET`)
      const { bytes } = await applyOperation(plain, { op: 'watermark', text: 'سري للغاية', size: 90, bold: true, colour: '#cc4d4d', opacity: 0.3, rotation: 45, position: 'center' })
      const before = drawn(bytes)
      expect(before.slanted.length).toBeGreaterThan(0)
      const after = drawn((await tool.run(bytes)).bytes)
      tool.check(after)
      expect(after.slanted).toEqual(before.slanted)
      const { different, coloured } = compared(before, after)
      expect(coloured).toBeGreaterThan(1000)
      expect(different).toBe(0)
    })

    it(`${tool.name}: a solid one in front still covers the words, one behind does not`, async () => {
      for (const form of [undefined, 'mark', 'page'] as const) {
        const front = await page({ front: true, opacity: 1, ...(form ? { form } : {}) })
        const a = drawn(front)
        expect(covered(a, drawn((await tool.run(front)).bytes)), `in front, ${form}`).toBe(0)
      }
      const behind = await page({ front: false, opacity: 1 })
      const a = drawn(behind)
      const b = drawn((await tool.run(behind)).bytes)
      // The words show over it, as many as before (they were changed, so not the same pixels).
      const dark = (d: Drawn): number => d.px.reduce((n, _, i) => n + (i % 3 === 0 && d.px[i]! < 60 && d.px[i + 1]! < 60 ? 1 : 0), 0)
      expect(dark(b)).toBeGreaterThan(dark(a) * 0.95)
    })

    it(`${tool.name}: again and again`, async () => {
      let bytes = await page({ front: true })
      const before = drawn(bytes)
      for (let i = 0; i < 4; i++) bytes = (await (tool.name === 'Edit text' ? editLine(bytes, 10 + i) : tool.name === 'Replace all' ? applyOperation(bytes, { op: 'replaceAll', find: i ? ['sum', 'all', 'ill'][i - 1]! : 'total', replace: ['sum', 'all', 'ill', 'li'][i]!, matchCase: false, wholeWords: false }) : applyOperation(bytes, { op: 'formatText', scale: i % 2 ? 0.8 : 1.25 }))).bytes
      const after = drawn(bytes)
      expect(after.slanted).toEqual(before.slanted)
      expect(compared(before, after).different).toBe(0)
    })
  }

  it('also when a paragraph is deleted', async () => {
    const bytes = await page({ front: true })
    const before = drawn(bytes)
    const after = drawn((await editLine((await editLine(bytes, 14, '')).bytes, 15, '')).bytes)
    expect(after.level).toHaveLength(LINES - 2)
    expect(after.slanted).toEqual(before.slanted)
    expect(compared(before, after).different).toBe(0)
  })

  it('and a watermark drawn on several pages from one form still is', async () => {
    const target = await PDFDocument.create()
    const [form] = await target.embedPdf(await (async () => {
      const mark = await PDFDocument.create()
      mark.addPage([595, 842]).drawText('CONFIDENTIAL 2026', { x: 80, y: 200, size: 48, rotate: degrees(45), color: RED, opacity: 0.3 })
      return mark.save()
    })())
    const font = await target.embedFont(StandardFonts.Helvetica)
    for (let n = 0; n < 3; n++) {
      const p = target.addPage([595, 842])
      for (let i = 0; i < LINES; i++) p.drawText(`Line ${i + 1}: plain words of a report, total ${1000 + i}.`, { x: 60, y: 700 - i * 22, size: 11, font })
      p.drawPage(form!)
    }
    const { bytes: out } = await applyOperation(await target.save(), { op: 'formatText', scale: 1.2, pages: [1] })
    const doc = openPdf(out)
    try {
      const forms = [0, 1, 2].map((i) => {
        const found: number[] = []
        doc.findPage(i).get('Resources').get('XObject').forEach((x) => {
          if (x.get('Subtype').asName() === 'Form') found.push(x.asIndirect())
        })
        return found
      })
      expect(forms[1]).toEqual(expect.arrayContaining(forms[0]!))
      expect(forms[2]).toEqual(forms[0])
    } finally {
      free(doc)
    }
    for (const i of [0, 1, 2]) expect(drawn(out, i).slanted).toEqual(['CONFIDENTIAL 2026'])
  })
})

describe('where a watermark cannot be kept whole', () => {
  // The watermark is in a marked part of the same block as the text: nothing can be put between them.
  const stuck = raw(`BT /F1 11 Tf ${lines} 0.8 0.3 0.3 rg /F1 48 Tf /Span <</MCID 0>> BDC ${MARK} EMC ET`)
  const crossedBy = (bytes: Uint8Array): number => {
    const doc = openPdf(bytes)
    try {
      return paragraphs(styledLines(doc, 0)).length
    } finally {
      free(doc)
    }
  }

  it('Format all text leaves what it crosses, changes the rest and counts them', async () => {
    const before = drawn(stuck)
    const r = await applyOperation(stuck, { op: 'formatText', scale: 1.2 })
    const { count, skipped } = r.note!.values as { count: number; skipped: number }
    expect(r.note!.key).toBe('note.formattedSome')
    expect(count).toBeGreaterThan(3)
    expect(skipped).toBeGreaterThan(5)
    expect(count + skipped).toBe(crossedBy(stuck))
    const after = drawn(r.bytes)
    expect(after.level).toHaveLength(LINES)
    expect(after.slanted).toEqual(before.slanted)
    expect(compared(before, after).different).toBe(0)
  })

  it('Edit text changes nothing and says why; Replace all skips it', async () => {
    await expect(editLine(stuck, 14)).rejects.toMatchObject({ code: 'edit-unsafe', key: 'error.crossed' })
    const r = await applyOperation(stuck, { op: 'replaceAll', find: 'total', replace: 'sum', matchCase: false, wholeWords: false })
    expect(r.note!.key).toBe('note.replacedSome')
    expect(drawn(r.bytes).slanted).toEqual(['CONFIDENTIAL 2026'])
  })

  it('has its message in English and Arabic', () => {
    expect(translate('en', 'error.crossed')).toMatch(/watermark/)
    expect(translate('ar', 'error.crossed')).toMatch(/علامة مائية/)
  })
})

describe('a redaction mark still takes everything under it', () => {
  it('the watermark included', async () => {
    const bytes = await page({ front: true })
    const marked = await applyOperation(bytes, { op: 'redactMark', marks: [{ page: 0, box: [50, 300, 545, 420] }] })
    const out = await applyOperation(marked.bytes, { op: 'redactApply' })
    expect(drawn(out.bytes).slanted.join('')).not.toContain('CONFIDENTIAL')
  })
})
