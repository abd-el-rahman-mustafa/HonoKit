import { degrees, PDFDocument, StandardFonts } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import { pageMarkups } from '@engine/markup'
import { free, mupdf, openPdf, saveBytes } from '@engine/mupdf'
import { extractLines } from '@engine/text'
import { applyOperation } from '@ops/index'

/** Marking text that is marked already: one colour in the other's place, and the same tool takes it off (docs/decisions.md §161). */

const YELLOW = '#facc15'
const GREEN = '#86efac'
type Mode = 'add' | 'toggle' | 'remove'
type Kind = 'highlight' | 'underline' | 'strikeout'

async function page(rotate = 0): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const p = pdf.addPage([400, 300])
  p.drawText('alpha bravo charlie delta', { x: 40, y: 200, size: 14, font })
  p.drawText('second line of words', { x: 40, y: 182, size: 14, font })
  if (rotate) p.setRotation(degrees(rotate))
  return new Uint8Array(await pdf.save())
}

/** Marks from the first letter of one word to the last of another. */
async function mark(bytes: Uint8Array, from: string, to: string, colour: string, mode?: Mode, kind: Kind = 'highlight', deep = false): Promise<Uint8Array> {
  const doc = openPdf(bytes)
  const lines = extractLines(doc, 0)
  free(doc)
  const at = (word: string, last: boolean): [number, number] => {
    const line = lines.find((l) => l.text.includes(word))!
    const g = line.glyphs[line.text.indexOf(word) + (last ? word.length - 1 : 0)]!
    const [w, h] = [g.box[2] - g.box[0], g.box[3] - g.box[1]]
    // Into the letter's outer side, along the line whichever way it runs.
    const upright = Math.abs(line.box[2] - line.box[0]) > Math.abs(line.box[3] - line.box[1])
    const side = deep ? 0.5 : last ? 0.85 : 0.15
    return upright ? [g.box[0] + w * side, g.box[1] + h / 2] : [g.box[0] + w / 2, g.box[1] + h * side]
  }
  const out = await applyOperation(bytes, { op: 'markup', page: 0, markup: { kind, from: at(from, false), to: at(to, true), colour, ...(mode ? { mode } : {}) } })
  return out.bytes
}

/** Each mark: its kind, colour and the letters under it. */
function marks(bytes: Uint8Array): string[] {
  const doc = openPdf(bytes)
  const lines = extractLines(doc, 0)
  const found = pageMarkups(doc, 0).map((m) => {
    const under = lines.flatMap((l) => {
      const text = l.glyphs.filter((g) => m.lines!.some((b) => (g.box[0] + g.box[2]) / 2 > b[0] && (g.box[0] + g.box[2]) / 2 < b[2] && (g.box[1] + g.box[3]) / 2 > b[1] && (g.box[1] + g.box[3]) / 2 < b[3])).map((g) => g.c).join('').trim()
      return text ? [text] : []
    })
    return `${m.kind} ${m.colour} ${under.join(' | ')}`
  })
  free(doc)
  return found.sort()
}

describe('marking text that is marked already', () => {
  it('puts the new colour in place of the old, there only', async () => {
    const all = await mark(await page(), 'alpha', 'delta', YELLOW)
    expect(marks(all)).toEqual([`highlight ${YELLOW} alpha bravo charlie delta`])
    const two = await mark(all, 'bravo', 'charlie', GREEN)
    expect(marks(two)).toEqual([`highlight ${GREEN} bravo charlie`, `highlight ${YELLOW} alpha  delta`])
    expect(marks(await mark(two, 'alpha', 'delta', GREEN))).toEqual([`highlight ${GREEN} alpha bravo charlie delta`])
  })

  it('has two colours meet without a dark edge between them', async () => {
    let bytes = await mark(await mark(await page(), 'alpha', 'delta', YELLOW), 'bravo', 'charlie', GREEN)
    const colours = (b: Uint8Array): Set<string> => {
      const doc = openPdf(b)
      const p = doc.loadPage(0)
      const pix = p.toPixmap(mupdf.Matrix.scale(4, 4), mupdf.ColorSpace.DeviceRGB, false)
      const [px, stride] = [pix.getPixels(), pix.getStride()]
      const seen = new Set<string>()
      // Along the foot of the line, under the letters.
      const y = 87 * 4
      for (let x = 45 * 4; x < 180 * 4; x++) seen.add([0, 1, 2].map((i) => px[y * stride + x * 3 + i]!.toString(16).padStart(2, '0')).join(''))
      free(pix, p, doc)
      return seen
    }
    expect([...colours(bytes)].filter((c) => !['facc15', 'facc14', '86efac'].includes(c)).length).toBeLessThanOrEqual(2)
    expect(colours(bytes).size).toBeGreaterThan(1)
    // Also after its colour is changed.
    const doc = openPdf(bytes)
    const m = pageMarkups(doc, 0).find((k) => k.colour === GREEN)!
    free(doc)
    bytes = (await applyOperation(bytes, { op: 'changeMarkup', page: 0, index: m.index, box: m.box, change: { kind: 'revise', colour: '#7dd3fc' } })).bytes
    expect([...colours(bytes)].filter((c) => !['facc15', 'facc14', '7dd3fc'].includes(c)).length).toBeLessThanOrEqual(2)
  })

  it('marks the first and last letters too, from the middle of one to the middle of the other', async () => {
    expect(marks(await mark(await page(), 'alpha', 'bravo', YELLOW, 'add', 'highlight', true))).toEqual([`highlight ${YELLOW} alpha bravo`])
  })

  it('makes one mark of two in one colour', async () => {
    const one = await mark(await page(), 'alpha', 'bravo', YELLOW, 'toggle')
    expect(marks(await mark(one, 'bravo', 'delta', YELLOW, 'toggle'))).toEqual([`highlight ${YELLOW} alpha bravo charlie delta`])
  })

  it('takes the mark off with the same colour again, or a part of it', async () => {
    const all = await mark(await page(), 'alpha', 'delta', YELLOW, 'toggle')
    expect(marks(await mark(all, 'alpha', 'delta', YELLOW, 'toggle'))).toEqual([])
    expect(marks(await mark(all, 'bravo', 'charlie', YELLOW, 'toggle'))).toEqual([`highlight ${YELLOW} alpha  delta`])
    expect(marks(await mark(await mark(all, 'alpha', 'bravo', YELLOW, 'toggle'), 'charlie', 'delta', YELLOW, 'toggle'))).toEqual([])
  })

  it('leaves other kinds of marks alone, and Remove takes them all', async () => {
    const both = await mark(await mark(await page(), 'alpha', 'delta', YELLOW), 'bravo', 'charlie', '#e11d48', 'toggle', 'underline')
    expect(marks(both)).toHaveLength(2)
    expect(marks(await mark(both, 'bravo', 'charlie', YELLOW, 'remove'))).toEqual([`highlight ${YELLOW} alpha  delta`])
    expect(marks(await mark(both, 'alpha', 'delta', YELLOW, 'remove'))).toEqual([])
  })

  it('takes off marks that lie on each other, as older files have them', async () => {
    const doc = openPdf(await mark(await page(), 'alpha', 'delta', YELLOW))
    const p = doc.loadPage(0) as mupdf.PDFPage
    const quads = p.getAnnotations()[0]!.getQuadPoints()
    const second = p.createAnnotation('Highlight')
    second.setColor([1, 0.5, 0])
    second.setQuadPoints(quads)
    second.update()
    const stacked = saveBytes(doc)
    free(p, doc)
    expect(marks(stacked)).toHaveLength(2)
    expect(marks(await mark(stacked, 'alpha', 'delta', GREEN))).toEqual([`highlight ${GREEN} alpha bravo charlie delta`])
    expect(marks(await mark(stacked, 'alpha', 'delta', YELLOW, 'remove'))).toEqual([])
  })

  it('works over several lines, and on a turned page', async () => {
    const all = await mark(await page(), 'bravo', 'line', YELLOW)
    expect(marks(await mark(all, 'delta', 'second', GREEN))).toEqual([`highlight ${GREEN} delta | second`, `highlight ${YELLOW} bravo charlie | line`])
    const turned = await mark(await page(90), 'alpha', 'delta', YELLOW)
    expect(marks(await mark(turned, 'bravo', 'charlie', YELLOW, 'toggle'))).toEqual([`highlight ${YELLOW} alpha  delta`])
  })

  it('keeps a comment written on the mark, and a locked mark', async () => {
    const all = await mark(await page(), 'alpha', 'delta', YELLOW)
    const change = (edit: (a: mupdf.PDFAnnotation) => void): Uint8Array => {
      const doc = openPdf(all)
      const p = doc.loadPage(0) as mupdf.PDFPage
      edit(p.getAnnotations()[0]!)
      const out = saveBytes(doc)
      free(p, doc)
      return out
    }
    const noted = await mark(change((a) => a.setContents('See this')), 'alpha', 'delta', GREEN)
    expect(marks(noted)).toEqual([`highlight ${GREEN} alpha bravo charlie delta`])
    const doc = openPdf(noted)
    expect(pageMarkups(doc, 0)[0]!.text).toBe('See this')
    free(doc)
    const locked = change((a) => a.setFlags(4 | 128))
    await expect(mark(locked, 'alpha', 'delta', YELLOW, 'remove')).rejects.toMatchObject({ key: 'error.markupLocked' })
    expect(marks(await mark(locked, 'alpha', 'delta', GREEN))).toHaveLength(2)
  })
})
