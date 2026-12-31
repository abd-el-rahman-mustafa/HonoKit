import type { mupdf } from './mupdf'

/**
 * The stretches of text a highlight, underline or strike-through covers, one quad per line, taken
 * apart and put together along the line they are on (docs/decisions.md §161). A line may run at any
 * angle, and other programs list a quad's corners in other orders: only its extent along and across
 * the line is used.
 */

type Quad = mupdf.Quad
type Span = [number, number]

interface Frame {
  /** The direction of the line, and across it. */
  u: Span
  v: Span
}

/** Of a line's height: narrower than this is no letter, only what rounding left. */
const SLIVER = 0.12

function frameOf(q: Quad): Frame {
  const [dx, dy] = [q[2] - q[0], q[3] - q[1]]
  const length = Math.hypot(dx, dy)
  const u: Span = length > 0 ? [dx / length, dy / length] : [1, 0]
  return { u, v: [-u[1], u[0]] }
}

function span(q: Quad, axis: Span): Span {
  const at = [0, 2, 4, 6].map((i) => q[i]! * axis[0] + q[i + 1]! * axis[1])
  return [Math.min(...at), Math.max(...at)]
}

function quadOf(f: Frame, [a, b]: Span, [top, bottom]: Span): Quad {
  const corner = (x: number, y: number): Span => [x * f.u[0] + y * f.v[0], x * f.u[1] + y * f.v[1]]
  return [...corner(a, top), ...corner(b, top), ...corner(a, bottom), ...corner(b, bottom)] as Quad
}

const lengthOf = (s: Span): number => s[1] - s[0]
const shared = (a: Span, b: Span): number => Math.min(a[1], b[1]) - Math.max(a[0], b[0])

/** Whether both are on one line of text (not two lines that touch) and share some of it. */
export function sameLine(a: Quad, b: Quad): boolean {
  const f = frameOf(a)
  const g = frameOf(b)
  if (Math.abs(f.u[0] * g.u[1] - f.u[1] * g.u[0]) > 0.1) return false
  const [av, bv] = [span(a, f.v), span(b, f.v)]
  const height = Math.min(lengthOf(av), lengthOf(bv))
  return shared(av, bv) > height * 0.5 && shared(span(a, f.u), span(b, f.u)) > height * SLIVER
}

/** What is left of the quads once the text under `cut` is taken off; a piece cut from one stays only if it `holds` letters. */
export function without(quads: Quad[], cut: Quad[], holds: (piece: Quad) => boolean): Quad[] {
  return quads.flatMap((q) => {
    const over = cut.filter((c) => sameLine(q, c))
    if (!over.length) return [q]
    const f = frameOf(q)
    const across = span(q, f.v)
    let left: Span[] = [span(q, f.u)]
    for (const c of over) {
      const [a, b] = span(c, f.u)
      left = left.flatMap(([x, y]): Span[] => (b <= x || a >= y ? [[x, y]] : [[x, Math.min(a, y)], [Math.max(b, x), y]]))
    }
    return left.filter((s) => lengthOf(s) > lengthOf(across) * SLIVER).map((s) => quadOf(f, s, across)).filter(holds)
  })
}

/** Whether all of the text in `quads` lies under `by`. */
export const covered = (quads: Quad[], by: Quad[], holds: (piece: Quad) => boolean): boolean => without(quads, by, holds).length === 0

/** Both together, stretches that share text on a line as one. */
export function joined(quads: Quad[], more: Quad[]): Quad[] {
  const out = [...quads]
  for (const q of more) {
    let one = q
    for (let i = out.findIndex((o) => sameLine(o, one)); i >= 0; i = out.findIndex((o) => sameLine(o, one))) {
      const f = frameOf(one)
      const [a, b] = [one, out[i]!].map((x) => ({ along: span(x, f.u), across: span(x, f.v) })) as [{ along: Span; across: Span }, { along: Span; across: Span }]
      const hull = (x: Span, y: Span): Span => [Math.min(x[0], y[0]), Math.max(x[1], y[1])]
      one = quadOf(f, hull(a.along, b.along), hull(a.across, b.across))
      out.splice(i, 1)
    }
    out.push(one)
  }
  return out
}
