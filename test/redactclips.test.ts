import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFName, degrees } from 'pdf-lib'
import { applyRedactions, markForRedaction } from '@engine/redact'
import { free, mupdf, openPdf } from '@engine/mupdf'

/**
 * Letters can be drawn as a clip with a colour or a picture shown through them. Their outline must
 * not stay in the file under a redaction mark, on the page or in a form it draws, and what shows
 * outside the mark must not change (decisions §157).
 */

const W = 300
const H = 200
const MARK: [number, number, number, number] = [100, 50, 200, 150]

/** Two pages with the same content; `forms` are drawn as /X0, /X1 … and may draw each other. */
async function sample(content: string, forms: string[] = [], turned = 0): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const refs = forms.map(() => pdf.context.nextRef())
  const xobjects = Object.fromEntries(refs.map((r, i) => [`X${i}`, r]))
  forms.forEach((f, i) => pdf.context.assign(refs[i]!, pdf.context.stream(f, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, W, H], Resources: { XObject: xobjects } })))
  for (let i = 0; i < 2; i++) {
    const page = pdf.addPage([W, H])
    page.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.stream(content)))
    page.node.set(PDFName.of('Resources'), pdf.context.obj({ XObject: xobjects }))
    if (turned) page.setRotation(degrees(turned))
  }
  return new Uint8Array(await pdf.save())
}

const redact = async (bytes: Uint8Array, box = MARK): Promise<Uint8Array> => (await applyRedactions(markForRedaction(bytes, [{ page: 0, box }]), { fill: [0, 0, 0], sanitize: false })).bytes

/** Every stream of the file that can hold drawing instructions, as text, but the other page's. */
function streams(bytes: Uint8Array): string {
  const doc = openPdf(bytes)
  try {
    const other = doc.findPage(1).get('Contents').asIndirect()
    let out = ''
    for (let i = 1; i < doc.countObjects(); i++) {
      if (i === other) continue
      const o = doc.newIndirect(i)
      if (o.isStream()) out += `${Buffer.from(o.readStream().asUint8Array()).toString('latin1')}\n`
    }
    return out
  } finally {
    free(doc)
  }
}

/** The page's grey values at three times its size. */
function picture(bytes: Uint8Array, page = 0): { width: number; at: (x: number, y: number) => number } {
  const doc = openPdf(bytes)
  const p = doc.loadPage(page)
  const pix = p.toPixmap(mupdf.Matrix.scale(3, 3), mupdf.ColorSpace.DeviceGray, false)
  const data = new Uint8Array(pix.getPixels())
  const [width, stride] = [pix.getWidth(), pix.getStride()]
  free(pix, p, doc)
  return { width, at: (x, y) => data[y * stride + x]! }
}

/** How many pixels outside the mark (and the hair round it) are not as they were. */
function changedOutside(before: Uint8Array, after: Uint8Array, box = MARK, size: [number, number] = [W, H]): number {
  const [a, b] = [picture(before), picture(after)]
  let n = 0
  for (let y = 0; y < size[1] * 3; y++)
    for (let x = 0; x < size[0] * 3; x++) {
      if (x >= box[0] * 3 - 3 && x <= box[2] * 3 + 3 && y >= box[1] * 3 - 3 && y <= box[3] * 3 + 3) continue
      if (Math.abs(a.at(x, y) - b.at(x, y)) > 24) n++
    }
  return n
}

/** Colour through the clip in bands that the mark does not touch, so that it is only the clip that is judged. */
const BANDS = '0.2 g 0 0 98 200 re f 202 0 98 200 re f 98 0 104 48 re f 98 152 104 48 re f'
// A ring reaching out of the mark on every side: an outline of curves with a hole.
const RING = '60 100 m 60 170 240 170 240 100 c 240 30 60 30 60 100 c h 80 100 m 80 50 220 50 220 100 c 220 150 80 150 80 100 c h'

describe('outlines that only clip, under a mark', () => {
  it('keeps no point of a letter that lies under the mark', async () => {
    const letter = '111.25 80 m 131.5 120 l 140 125 151.75 110 151.75 80 c h'
    for (const [content, forms] of [
      [`q ${letter} W n 1 0 0 rg 0 0 300 200 re f Q`, []],
      [`q ${letter} W* n 1 0 0 rg 0 0 300 200 re f Q`, []],
      [`q ${letter} n Q`, []],
      ['/X0 Do', [`q ${letter} W n 1 0 0 rg 0 0 300 200 re f Q`]],
      ['/X0 Do', ['q 1 0 0 1 0 0 cm /X1 Do Q', `q ${letter} W n 1 0 0 rg 0 0 300 200 re f Q`]]
    ] as Array<[string, string[]]>) {
      const bytes = await sample(content, forms)
      expect(streams(bytes) + content).toContain('151.75')
      const out = await redact(bytes)
      // The other page draws the shared form still, once.
      const kept = streams(out).split('131.5').length - 1
      expect(kept, content).toBe(forms.length ? 1 : 0)
      expect(changedOutside(bytes, out)).toBe(0)
    }
  })

  it('cuts a larger outline at the mark, and the rest looks the same', async () => {
    for (const rule of ['W', 'W*']) {
      const bytes = await sample(`q ${RING} ${rule} n ${BANDS} Q`)
      const out = await redact(bytes)
      expect(changedOutside(bytes, out), rule).toBe(0)
      expect(streams(out)).not.toContain('80 150 80 100')
      // Something of it is really there: the ring's left side is dark in both.
      expect(picture(bytes).at(70 * 3, 100 * 3)).toBeLessThan(90)
      expect(picture(out).at(70 * 3, 100 * 3)).toBeLessThan(90)
    }
  })

  it('works on a turned page and under a scale', async () => {
    const scaled = RING.replace(/\d+/g, (n) => String(Number(n) / 2))
    const bytes = await sample(`q 2 0 0 2 0 0 cm ${scaled} W n 0.5 0 0 0.5 0 0 cm ${BANDS} Q`, [], 90)
    const box: [number, number, number, number] = [50, 100, 150, 200]
    const out = await redact(bytes, box)
    expect(changedOutside(bytes, out, box, [H, W])).toBe(0)
    expect(streams(out)).not.toContain('40 75 40 50')
  })

  it('leaves alone a plain box, an outline round the mark and one beside it', async () => {
    const round = '20 10 m 280 10 l 290 10 290 20 290 20 c 290 190 l 10 190 l 10 20 l 10 10 20 10 20 10 c h'
    for (const path of ['90 20 60 160 re', round, '10 10 m 30 60 l 50 10 l h']) {
      const bytes = await sample(`q ${path} W n ${BANDS} Q`)
      const out = await redact(bytes)
      const [last] = path.split(' ').slice(-1)
      expect(streams(out).replace(/\s+/g, ' ')).toContain(last === 're' ? '90 20 60 160 re' : last === 'h' && path === round ? '290 190 l' : '30 60 l')
      expect(changedOutside(bytes, out)).toBe(0)
    }
  })

  it('does not change a page that draws the same form', async () => {
    const bytes = await sample('/X0 Do', [`q ${RING} W n ${BANDS} Q`])
    const out = await redact(bytes)
    const [a, b] = [picture(bytes, 1), picture(out, 1)]
    let n = 0
    for (let y = 0; y < H * 3; y++) for (let x = 0; x < W * 3; x++) if (a.at(x, y) !== b.at(x, y)) n++
    expect(n).toBe(0)
  })
})
