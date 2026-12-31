import { free, mupdf, type PdfDoc } from './mupdf'
import { rewriteContents, tokens, type Token } from './contentfix'
import type { Box } from './letters'

/**
 * Outlines that only clip, under a redaction mark (docs/decisions.md §157). MuPDF's redaction takes
 * the drawings and the colours under a mark but leaves a path that paints nothing itself ("W n"),
 * so letters drawn as a clip with a colour or a picture through them could still be traced from the
 * file (measured on 1.28.1, on the page and in forms). Here such a path is cut at the mark's edge:
 * what shows outside the mark stays exactly as it was, and no point under it is kept.
 *
 * Run after MuPDF's redaction, which gives the page its own copy of every form it draws.
 */

type Point = [number, number]
type Matrix = mupdf.Matrix

const MOVES = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're'])
const ENDS = new Set(['n', 'f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*'])

/** One closed outline: its points as displayed, its place in the source, and whether it is one plain box. */
interface Contour {
  points: Point[]
  start: number
  end: number
  box: boolean
}

const at = (m: Matrix, x: number, y: number): Point => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]]

/** Whether the segment a–b passes through the inside of a box. */
function passes(a: Point, b: Point, box: Box): boolean {
  let from = 0
  let to = 1
  for (const k of [0, 1] as const) {
    const d = b[k] - a[k]
    if (Math.abs(d) < 1e-9) {
      if (a[k] <= box[k] || a[k] >= box[k + 2]!) return false
      continue
    }
    const t0 = (box[k] - a[k]) / d
    const t1 = (box[k + 2]! - a[k]) / d
    from = Math.max(from, Math.min(t0, t1))
    to = Math.min(to, Math.max(t0, t1))
    if (from >= to) return false
  }
  return true
}

const crosses = (points: Point[], box: Box): boolean => points.some((p, i) => passes(p, points[(i + 1) % points.length]!, box))

/** The part of an outline on one side of a line (Sutherland–Hodgman): `side` 1 keeps what is at or past `v`, −1 what is before it. */
function half(points: Point[], k: 0 | 1, v: number, side: 1 | -1): Point[] {
  const out: Point[] = []
  points.forEach((p, i) => {
    const q = points[(i + 1) % points.length]!
    const inP = (p[k] - v) * side >= 0
    const inQ = (q[k] - v) * side >= 0
    if (inP) out.push(p)
    if (inP !== inQ) {
      const t = (v - p[k]) / (q[k] - p[k])
      const cut: Point = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]
      cut[k] = v
      out.push(cut)
    }
  })
  return out
}

/**
 * An outline without what lies in `box`: its parts left, right, above and below. Each is cut by
 * straight edges only, which keeps the winding of every point outside, so holes stay holes.
 */
function outside(points: Point[], box: Box): Point[][] {
  const middle = half(half(points, 0, box[0], 1), 0, box[2], -1)
  return [half(points, 0, box[0], -1), half(points, 0, box[2], 1), half(middle, 1, box[1], -1), half(middle, 1, box[3], 1)].filter((p) => Math.abs(area(p)) > 1e-4)
}

const area = (p: Point[]): number => p.reduce((n, a, i) => n + a[0] * p[(i + 1) % p.length]![1] - p[(i + 1) % p.length]![0] * a[1], 0) / 2

/** The points of a curve after its first, close enough to it that no eye can tell. */
function curve(a: Point, b: Point, c: Point, d: Point): Point[] {
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]) + Math.hypot(c[0] - b[0], c[1] - b[1]) + Math.hypot(d[0] - c[0], d[1] - c[1])
  const steps = Math.min(100, Math.max(6, Math.ceil(length)))
  return Array.from({ length: steps }, (_v, i) => {
    const t = (i + 1) / steps
    const u = 1 - t
    const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t]
    return [0, 1].map((k) => w[0]! * a[k]! + w[1]! * b[k]! + w[2]! * c[k]! + w[3]! * d[k]!) as Point
  })
}

const isBox = (p: Point[]): boolean => {
  const q = p.filter((a, i) => i === 0 || Math.hypot(a[0] - p[i - 1]![0], a[1] - p[i - 1]![1]) > 1e-6)
  if (q.length === 5 && Math.hypot(q[0]![0] - q[4]![0], q[0]![1] - q[4]![1]) < 1e-6) q.pop()
  return q.length === 4 && q.every((a, i) => Math.abs(a[0] - q[(i + 1) % 4]![0]) < 1e-3 || Math.abs(a[1] - q[(i + 1) % 4]![1]) < 1e-3)
}

interface State {
  ctm: Matrix
  stack: Matrix[]
}

/** One stream with its clipping outlines cut at the marks; `draw` is called for every form it draws. */
export function cutStream(source: string, marks: Box[], state: State, draw: (name: string, ctm: Matrix) => void): { text: string; count: number } {
  const edits: Array<{ start: number; end: number; text: string }> = []
  let operands: Token[] = []
  let contours: Contour[] = []
  let now: Point = [0, 0] // in the path's own space
  let first: Point = [0, 0]
  let clips = false
  for (const t of tokens(source)) {
    if (t.kind !== 'op') {
      operands.push(t)
      continue
    }
    const v = t.value
    const n = operands.filter((o) => o.kind === 'number').map((o) => Number(o.value))
    const start = operands[0]?.start ?? t.start
    if (v === 'q') state.stack.push(state.ctm)
    else if (v === 'Q') state.ctm = state.stack.pop() ?? state.ctm
    else if (v === 'cm' && n.length >= 6) state.ctm = mupdf.Matrix.concat(n.slice(-6) as unknown as Matrix, state.ctm)
    else if (v === 'Do') {
      const name = operands.at(-1)?.value
      if (name?.startsWith('/')) draw(name.slice(1), state.ctm)
    } else if (v === 'W' || v === 'W*') clips = true
    else if (MOVES.has(v)) {
      const show = (x: number, y: number): Point => at(state.ctm, x, y)
      if (v === 're' && n.length >= 4) {
        const [x, y, w, h] = n.slice(-4) as [number, number, number, number]
        contours.push({ points: [show(x, y), show(x + w, y), show(x + w, y + h), show(x, y + h)], start, end: t.end, box: true })
        now = first = [x, y]
      } else if (v === 'm' && n.length >= 2) {
        now = first = [n.at(-2)!, n.at(-1)!]
        contours.push({ points: [show(...now)], start, end: t.end, box: false })
      } else {
        const last = contours.at(-1)
        if (last) {
          last.end = t.end
          last.box = false
          if (v === 'h') now = first
          else if (v === 'l' && n.length >= 2) {
            now = [n.at(-2)!, n.at(-1)!]
            last.points.push(show(...now))
          } else if (v === 'c' ? n.length >= 6 : n.length >= 4) {
            const k = n.slice(v === 'c' ? -6 : -4)
            const p: Point[] = []
            for (let i = 0; i < k.length; i += 2) p.push([k[i]!, k[i + 1]!])
            const [b, c, d] = v === 'c' ? [p[0]!, p[1]!, p[2]!] : v === 'v' ? [now, p[0]!, p[1]!] : [p[0]!, p[1]!, p[1]!]
            last.points.push(...curve(show(...now), show(...b), show(...c), show(...d)))
            now = d
          }
        }
      }
    } else if (ENDS.has(v)) {
      // One plain box is a frame round something, and says no more than the black box does.
      const frame = contours.length === 1 && (contours[0]!.box || isBox(contours[0]!.points))
      if (v === 'n' && contours.length && !frame) {
        const text = clips ? cutPath(source, contours, marks, state.ctm) : contours.some((c) => marks.some((m) => crosses(c.points, m))) ? '' : null
        if (text !== null) edits.push({ start: contours[0]!.start, end: contours.at(-1)!.end, text })
      }
      contours = []
      clips = false
    }
    operands = []
  }
  let text = source
  for (const e of edits.sort((a, b) => b.start - a.start)) text = `${text.slice(0, e.start)} ${e.text} ${text.slice(e.end)}`
  return { text, count: edits.length }
}

/** The path without what lies under the marks, or null when none of its edges does. */
function cutPath(source: string, contours: Contour[], marks: Box[], ctm: Matrix): string | null {
  if (!contours.some((c) => marks.some((m) => crosses(c.points, m)))) return null
  const back = mupdf.Matrix.invert(ctm)
  // A path with no room of its own shows nothing: an empty clip says the same.
  const nothing = '0 0 0 0 re'
  if (Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]) < 1e-12) return nothing
  const num = (x: number): string => String(+x.toFixed(6))
  const parts = contours.flatMap((c) => {
    if (!marks.some((m) => crosses(c.points, m))) return [source.slice(c.start, c.end)]
    const left = marks.reduce<Point[][]>((all, m) => all.flatMap((p) => (crosses(p, m) ? outside(p, m) : [p])), [c.points])
    return left.map((p) => `${p.map((q, i) => `${at(back, q[0], q[1]).map(num).join(' ')} ${i ? 'l' : 'm'}`).join(' ')} h`)
  })
  return parts.length ? parts.join(' ') : nothing
}

/** Cuts every outline that only clips at the marks of a page, in its own content and in the forms it draws. */
export function cutClips(doc: PdfDoc, pageIndex: number, marks: Box[]): number {
  if (!marks.length) return 0
  const page = doc.loadPage(pageIndex)
  let ctm: Matrix
  try {
    ctm = page.getTransform()
  } finally {
    free(page)
  }
  let changed = 0
  const draw = (resources: mupdf.PDFObject, depth: number, open: Set<number>) => (name: string, under: Matrix): void => {
    if (depth > 20 || !resources.isDictionary()) return
    const forms = resources.get('XObject')
    const form = forms.isDictionary() ? forms.get(name) : null
    if (!form?.isStream() || form.get('Subtype').toString() !== '/Form') return
    const id = form.isIndirect() ? form.asIndirect() : 0
    if (open.has(id)) return
    const m = form.get('Matrix')
    const own = m.isArray() && m.length === 6 ? ([0, 1, 2, 3, 4, 5].map((i) => m.get(i).asNumber()) as unknown as Matrix) : mupdf.Matrix.identity
    const buffer = form.readStream()
    const source = Buffer.from(buffer.asUint8Array()).toString('latin1')
    buffer.destroy()
    const inner = form.get('Resources')
    const state: State = { ctm: mupdf.Matrix.concat(own, under), stack: [] }
    const { text, count } = cutStream(source, marks, state, draw(inner.isDictionary() ? inner : resources, depth + 1, new Set([...open, id])))
    if (count) form.writeStream(Buffer.from(text, 'latin1'))
    changed += count
  }
  const state: State = { ctm, stack: [] }
  const resources = doc.findPage(pageIndex).getInheritable('Resources')
  changed += rewriteContents(doc, pageIndex, (source) => cutStream(source, marks, state, draw(resources, 0, new Set())))
  return changed
}
