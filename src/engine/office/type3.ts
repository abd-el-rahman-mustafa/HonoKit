import type { mupdf } from '../mupdf'
import type { PathCommand } from './truetype'

/**
 * A Type 3 font's glyphs as outlines (decisions §137). LibreOffice writes a font it cannot embed as
 * TrueType (a variable font such as Cairo) as Type 3: each glyph a little content stream that fills
 * its outline. Read back, they make a real font again, so the text stays text in its own shape.
 *
 * A glyph is read when it only fills paths (m l c v y re h, f F f* B b, under q Q cm). A glyph that
 * strokes, paints a picture or a shading, or uses another resource is left out: it cannot be a
 * TrueType outline, and its letters keep the stand-in.
 *
 * Outlines come in units of 1/1000 em (the font matrix applied), counter-clockwise outside (as CFF
 * draws them; truetype.ts turns cubic outlines round for TrueType).
 */

export interface Type3Outlines {
  /** Each code's outline; a code whose glyph cannot be read is missing. */
  glyphs: Map<number, PathCommand[]>
  /** The glyph's name for each code (the Encoding's Differences). */
  names: Map<number, string>
}

type M = [number, number, number, number, number, number]
/** `a` then `b`. */
const mul = (a: M, b: M): M => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]]
const apply = (m: M, x: number, y: number): [number, number] => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]]

interface Segment {
  kind: 'L' | 'C'
  /** Control points, then the end point. */
  pts: Array<[number, number]>
}
interface Contour {
  start: [number, number]
  segments: Segment[]
}

/** Numbers and operators of a glyph's content stream; null at anything a glyph outline cannot hold. */
function tokens(src: string): Array<number | string> | null {
  const out: Array<number | string> = []
  const re = /\s*(%[^\r\n]*|[-+]?(?:\d+\.?\d*|\.\d+)|[A-Za-z'"*]+[0-9]?|\/[^\s/[\]()<>{}%]*|\[|\]|\(|<<|>>|<|>|\{|\})/y
  let i = 0
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break
    re.lastIndex = i
    const m = re.exec(src)
    if (!m) return null
    i = re.lastIndex
    const t = m[1]!
    if (t.startsWith('%')) continue
    if (/^[-+]?(\d|\.\d)/.test(t)) out.push(Number(t))
    // Names, arrays, strings and dictionaries belong to operators a glyph outline cannot use
    // (gs, Do, sh, d with a dash array, BI inline pictures): the glyph is not read.
    else if (/^[/[\]()<>{}]/.test(t)) return null
    else out.push(t)
  }
  return out
}

/** Signed area of a contour's end points (positive: counter-clockwise, y up). */
function area(c: Contour): number {
  const pts = [c.start, ...c.segments.map((s) => s.pts[s.pts.length - 1]!)]
  let a = 0
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i]!
    const [x2, y2] = pts[(i + 1) % pts.length]!
    a += x1 * y2 - x2 * y1
  }
  return a / 2
}

/** The contour drawn the other way round. */
function reversed(c: Contour): Contour {
  const points = [c.start, ...c.segments.map((s) => s.pts[s.pts.length - 1]!)]
  const segments: Segment[] = []
  for (let i = c.segments.length - 1; i >= 0; i--) {
    const s = c.segments[i]!
    const end = points[i]!
    segments.push(s.kind === 'L' ? { kind: 'L', pts: [end] } : { kind: 'C', pts: [s.pts[1]!, s.pts[0]!, end] })
  }
  return { start: points[points.length - 1]!, segments }
}

/** One glyph's outline in 1/1000 em, or null when it is not only filled paths. */
export function glyphOutline(src: string, fontMatrix: M): PathCommand[] | null {
  const list = tokens(src)
  if (!list) return null
  const toUnits = fontMatrix.map((v) => v * 1000) as M
  let ctm: M = [1, 0, 0, 1, 0, 0]
  const stack: M[] = []
  const filled: Contour[] = []
  let path: Contour[] = []
  let cur: Contour | null = null
  let at: [number, number] = [0, 0]
  const args: number[] = []
  const point = (x: number, y: number): [number, number] => apply(mul(ctm, toUnits), x, y)
  const close = (): void => {
    if (cur && cur.segments.length) path.push(cur)
    cur = null
  }
  const segment = (s: Segment): void => {
    if (!cur) cur = { start: at, segments: [] }
    cur.segments.push(s)
    at = s.pts[s.pts.length - 1]!
  }
  for (const t of list) {
    if (typeof t === 'number') {
      args.push(t)
      continue
    }
    const a = args.splice(0)
    const last = (k: number): number[] | null => (a.length >= k ? a.slice(-k) : null)
    switch (t) {
      case 'd0':
      case 'd1':
      case 'w':
      case 'J':
      case 'j':
      case 'M':
      case 'i':
      case 'ri':
      // Colours: the glyph takes its text's colour in Office (one colour per run).
      case 'g':
      case 'G':
      case 'rg':
      case 'RG':
      case 'k':
      case 'K':
      case 'sc':
      case 'SC':
      case 'scn':
      case 'SCN':
        break
      case 'q':
        stack.push(ctm)
        break
      case 'Q':
        ctm = stack.pop() ?? ctm
        break
      case 'cm': {
        const m = last(6)
        if (!m) return null
        ctm = mul(m as M, ctm)
        break
      }
      case 'm': {
        const p = last(2)
        if (!p) return null
        close()
        at = point(p[0]!, p[1]!)
        cur = { start: at, segments: [] }
        break
      }
      case 'l': {
        const p = last(2)
        if (!p) return null
        segment({ kind: 'L', pts: [point(p[0]!, p[1]!)] })
        break
      }
      case 'c': {
        const p = last(6)
        if (!p) return null
        segment({ kind: 'C', pts: [point(p[0]!, p[1]!), point(p[2]!, p[3]!), point(p[4]!, p[5]!)] })
        break
      }
      case 'v': {
        const p = last(4)
        if (!p) return null
        segment({ kind: 'C', pts: [at, point(p[0]!, p[1]!), point(p[2]!, p[3]!)] })
        break
      }
      case 'y': {
        const p = last(4)
        if (!p) return null
        const end = point(p[2]!, p[3]!)
        segment({ kind: 'C', pts: [point(p[0]!, p[1]!), end, end] })
        break
      }
      case 're': {
        const p = last(4)
        if (!p) return null
        const [x, y, w, h] = p as [number, number, number, number]
        close()
        at = point(x, y)
        cur = { start: at, segments: [] }
        segment({ kind: 'L', pts: [point(x + w, y)] })
        segment({ kind: 'L', pts: [point(x + w, y + h)] })
        segment({ kind: 'L', pts: [point(x, y + h)] })
        close()
        break
      }
      case 'h':
        close()
        break
      case 'f':
      case 'F':
      case 'f*':
      case 'B':
      case 'B*':
      case 'b':
      case 'b*':
        close()
        filled.push(...path)
        path = []
        break
      case 'W':
      case 'W*':
        // A clip only cuts what follows: the outline is still what is filled.
        break
      case 'n':
        cur = null
        path = []
        break
      default:
        // Strokes (S s), pictures (Do, BI), shadings (sh), text (BT): not an outline.
        return null
    }
  }
  if (!filled.length) return []
  // Outside counter-clockwise, as CFF: the biggest contour says which way this glyph runs.
  const biggest = filled.reduce((b, c) => (Math.abs(area(c)) > Math.abs(area(b)) ? c : b))
  const contours = area(biggest) < 0 ? filled.map(reversed) : filled
  const out: PathCommand[] = []
  for (const c of contours) {
    out.push({ command: 'moveTo', args: [...c.start] })
    for (const s of c.segments) out.push(s.kind === 'L' ? { command: 'lineTo', args: [...s.pts[0]!] } : { command: 'bezierCurveTo', args: s.pts.flat() })
    out.push({ command: 'closePath', args: [] })
  }
  return out
}

/** A Type 3 font's glyphs by code; null when its matrix turns or skews (not a font's em). */
export function type3Outlines(
  font: mupdf.PDFObject,
  R: (o: mupdf.PDFObject) => mupdf.PDFObject,
  take: <T extends { destroy(): void } | null | undefined>(o: T) => T,
  streamText: (o: mupdf.PDFObject) => string
): Type3Outlines | null {
  const fm = R(take(font.get('FontMatrix')))
  const matrix: M = [0.001, 0, 0, 0.001, 0, 0]
  if (fm.isArray() && fm.length === 6) for (let i = 0; i < 6; i++) matrix[i] = take(fm.get(i)).asNumber()
  if (Math.abs(matrix[1]) > 1e-9 || Math.abs(matrix[2]) > 1e-9 || !(matrix[0] > 0) || !(matrix[3] > 0)) return null
  const procs = R(take(font.get('CharProcs')))
  if (!procs.isDictionary()) return null
  // Codes to glyph names: the Encoding's Differences (a Type 3 font has no built-in encoding).
  const names = new Map<number, string>()
  const enc = R(take(font.get('Encoding')))
  const diff = enc.isDictionary() ? R(take(enc.get('Differences'))) : null
  if (diff && diff.isArray()) {
    let code = 0
    for (let i = 0; i < diff.length; i++) {
      const v = take(diff.get(i))
      if (v.isNumber()) code = v.asNumber()
      else if (v.isName()) names.set(code++, v.asName())
    }
  }
  const glyphs = new Map<number, PathCommand[]>()
  for (const [code, name] of names) {
    // A glyph's stream stays as its reference (resolved, it is only its dictionary).
    const proc = take(procs.get(name))
    if (!proc || !proc.isStream()) continue
    let src = ''
    try {
      src = streamText(proc)
    } catch {
      continue
    }
    const outline = glyphOutline(src, matrix)
    if (outline) glyphs.set(code, outline)
  }
  return { glyphs, names }
}
