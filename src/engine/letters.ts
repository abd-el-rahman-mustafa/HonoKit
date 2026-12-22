import { free, mupdf, type PdfDoc } from './mupdf'

/**
 * The letters of a page with what they draw. The box MuPDF gives a letter runs from its font's
 * ascent to its descent and is much taller than the letter, so on closely set lines the boxes of
 * one line lie over the letters of the next. Redaction needs the drawn shape itself (its `ink`)
 * to tell a letter under a mark from one the mark only brushes.
 */

export type Box = [number, number, number, number]

export interface Letter {
  c: string
  /** The font's box, in displayed points: what MuPDF's redaction goes by. */
  box: Box
  /** Where the letter is set, on its baseline. */
  at: [number, number]
  /** What it draws; for a letter that draws nothing to see (a scan's text layer), where a letter would be. */
  ink: Box
  /** Whether the ink is really drawn by the letter. */
  drawn: boolean
  /** The axis its height runs along; null for slanted text. */
  up: 'x' | 'y' | null
  line: number
}

const empty = (b: Box): boolean => !(b[2] > b[0] && b[3] > b[1])
export const meet = (a: Box, b: Box): Box => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]
export const touch = (a: Box, b: Box): boolean => !empty(meet(a, b))

/** Runs `read` with every layer shown: what a hidden layer holds is in the file all the same. */
export function withAllLayers<T>(doc: PdfDoc, read: () => T): T {
  const hidden: number[] = []
  const count = doc.countLayers()
  for (let i = 0; i < count; i++) if (!doc.isLayerVisible(i)) hidden.push(i)
  for (const i of hidden) doc.setLayerVisible(i, true)
  try {
    return read()
  } finally {
    for (const i of hidden) doc.setLayerVisible(i, false)
  }
}

interface Drawn {
  code: number
  at: [number, number]
  ink: Box
  visible: boolean
}

/** Every glyph the page draws near `near`, with the bounds of its outline. */
function drawnGlyphs(page: mupdf.Page, near: Box[]): Drawn[] {
  const out: Drawn[] = []
  // Bounds come back one unit larger on every side: measured a thousand times up, that is nothing.
  const UP = 1000
  const read = (text: mupdf.Text, ctm: mupdf.Matrix, visible: boolean): void => {
    let last: Drawn | null = null
    text.walk({
      showGlyph(font, trm, glyph, code, wmode) {
        const m = mupdf.Matrix.concat(trm, ctm)
        const at: [number, number] = [m[4], m[5]]
        // The further letters of a ligature have no glyph of their own: they share its shape.
        if (glyph < 0) {
          if (last) out.push({ ...last, code })
          return
        }
        last = null
        const reach = 2 * Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3]))
        if (!near.some((n) => at[0] > n[0] - reach && at[0] < n[2] + reach && at[1] > n[1] - reach && at[1] < n[3] + reach)) return
        const one = new mupdf.Text()
        try {
          one.showGlyph(font, trm, glyph, code, wmode)
          const b = one.getBounds(null as unknown as mupdf.StrokeState, mupdf.Matrix.concat(ctm, mupdf.Matrix.scale(UP, UP)))
          last = { code, at, ink: [b[0] / UP, b[1] / UP, b[2] / UP, b[3] / UP], visible }
          out.push(last)
        } finally {
          free(one)
        }
      }
    })
  }
  const device = new mupdf.Device({
    fillText: (text: mupdf.Text, ctm: mupdf.Matrix) => read(text, ctm, true),
    strokeText: (text: mupdf.Text, _stroke: mupdf.StrokeState, ctm: mupdf.Matrix) => read(text, ctm, true),
    clipText: (text: mupdf.Text, ctm: mupdf.Matrix) => read(text, ctm, false),
    clipStrokeText: (text: mupdf.Text, _stroke: mupdf.StrokeState, ctm: mupdf.Matrix) => read(text, ctm, false),
    ignoreText: (text: mupdf.Text, ctm: mupdf.Matrix) => read(text, ctm, false)
  } as unknown as ConstructorParameters<typeof mupdf.Device>[0])
  try {
    page.run(device, mupdf.Matrix.identity)
    device.close()
  } finally {
    free(device)
  }
  return out
}

/** The letters of a page whose boxes lie near any of `near`, hidden layers included. */
export function lettersNear(doc: PdfDoc, pageIndex: number, near: Box[]): Letter[] {
  if (!near.length) return []
  return withAllLayers(doc, () => {
    const page = doc.loadPage(pageIndex)
    try {
      const byCode = new Map<number, Drawn[]>()
      const all = drawnGlyphs(page, near)
      for (const d of all) byCode.set(d.code, [...(byCode.get(d.code) ?? []), d])
      const nearest = (list: Drawn[], at: [number, number], within: number): Drawn | null => {
        let best: Drawn | null = null
        let least = within
        for (const d of list) {
          const away = Math.hypot(d.at[0] - at[0], d.at[1] - at[1])
          if (away < least) {
            least = away
            best = d
          }
        }
        return best
      }
      const out: Letter[] = []
      let line = -1
      const stext = page.toStructuredText('preserve-whitespace')
      try {
        stext.walk({
          beginLine() {
            line++
          },
          onChar(c: string, origin: mupdf.Point, _font: mupdf.Font, _size: number, quad: mupdf.Quad) {
            const xs = [quad[0], quad[2], quad[4], quad[6]]
            const ys = [quad[1], quad[3], quad[5], quad[7]]
            const box: Box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
            // The quad's corners: upper left, upper right, lower left, lower right.
            const dx = Math.abs(quad[0] - quad[4])
            const dy = Math.abs(quad[1] - quad[5])
            const up = dx < dy * 0.01 ? 'y' : dy < dx * 0.01 ? 'x' : null
            const height = Math.hypot(dx, dy)
            if (!near.some((n) => box[2] > n[0] - height && box[0] < n[2] + height && box[3] > n[1] - height && box[1] < n[3] + height)) return
            const at: [number, number] = [origin[0], origin[1]]
            const found = nearest(byCode.get(c.codePointAt(0) ?? 0) ?? [], at, height * 0.35) ?? nearest(all, at, height * 0.35)
            const drawn = !!found && found.visible && !empty(found.ink)
            // Nothing to see: about where a letter stands in its font's box.
            const guess: Box = up === 'x' ? [box[0] + height * 0.15, box[1], box[2] - height * 0.15, box[3]] : [box[0], box[1] + height * 0.15, box[2], box[3] - height * 0.15]
            out.push({ c, box, at, ink: drawn ? found.ink : guess, drawn, up, line })
          }
        })
      } finally {
        free(stext)
      }
      return out
    } finally {
      free(page)
    }
  })
}
