import { BRAND } from '@shared/brand'
import { smoothStroke } from '@shared/smooth'
import { PdfError } from './errors'
import { adoptFreeText, moveDrawn, recalled, reviseDrawn, touch } from './drawnMarkup'
import { free, mupdf, openPdf, saveBytes, type PdfDoc } from './mupdf'
import { covered, joined, sameLine, without } from './markquads'
import { extractLines, selectRange, selectText, type TextLine } from './text'
import { pageUnit } from './upright'

/**
 * Markup: highlight, underline and strike-through of text, freehand pen, rectangles,
 * ellipses, lines and arrows (docs/decisions.md §30).
 *
 * These are standard PDF annotations, as Acrobat's and Foxit's comment tools make — not
 * drawings merged into the page. Every reader shows them, they can be selected, moved and
 * deleted later (here or in any other editor), and the page's own content is untouched.
 * MuPDF draws their appearance, so they look the same everywhere.
 *
 * Coordinates are the page as displayed: points from the top-left, the same space the
 * text editor and MuPDF's annotation calls use.
 */

type Point = [number, number]
export type Box = [number, number, number, number]
type Rgb = [number, number, number]

export type MarkupKind = 'highlight' | 'underline' | 'strikeout' | 'ink' | 'rect' | 'ellipse' | 'line' | 'arrow' | 'note' | 'stamp' | 'textbox' | 'callout'

/**
 * What marking text does with marks of its kind already there (docs/decisions.md §161): `add` puts the
 * new colour in their place, `toggle` takes the mark off where all of the text has it in this colour
 * already (as Word's highlighter), and `remove` takes every highlight, underline and strike-through off.
 */
export type MarkMode = 'add' | 'toggle' | 'remove'

/** The text between two points, as a selection would take it. */
export interface TextMarkup {
  kind: 'highlight' | 'underline' | 'strikeout'
  from: Point
  to: Point
  colour: Rgb
  opacity?: number
  mode?: MarkMode
}

export type Markup =
  | TextMarkup
  | { kind: 'ink'; strokes: Point[][]; colour: Rgb; width: number; opacity?: number }
  | { kind: 'rect' | 'ellipse'; rect: Box; colour: Rgb; width: number; fill?: Rgb | null; opacity?: number }
  | { kind: 'line' | 'arrow'; from: Point; to: Point; colour: Rgb; width: number; opacity?: number }
  /** A sticky note: an icon on the page holding a comment, as Acrobat's "Add a comment". */
  | { kind: 'note'; at: Point; text: string; colour: Rgb }

export interface MarkupInfo {
  /** Position among the page's annotations; with `box`, identifies it. */
  index: number
  kind: MarkupKind | 'other'
  box: Box
  colour: string
  /** Markup that can be moved by dragging (text markup follows its text instead; a locked one stays). */
  movable: boolean
  /** Text markup: the lines it covers (`box` is around them all). */
  lines?: Box[]
  /** The comment written on it (a sticky note's text). */
  text: string
  author: string
  /** Last change, ms since 1970; 0 if unknown. */
  modified: number
  /** The annotation's object number (0 when it has none): what a reply's `replyTo` names. */
  id: number
  /** A reply (/IRT): the object number of the comment it answers, which may be on another page. */
  replyTo?: number
  /** A review state set on the comment it answers (/State: Accepted, Rejected, Completed…). */
  state?: string
}

const TYPES: Record<string, MarkupKind> = {
  Highlight: 'highlight',
  Underline: 'underline',
  StrikeOut: 'strikeout',
  Ink: 'ink',
  Square: 'rect',
  Circle: 'ellipse',
  Line: 'line',
  Text: 'note',
  Stamp: 'stamp',
  FreeText: 'textbox'
}

/**
 * Annotations this editor lists; widgets (form fields), links and popups are not markup, nor are
 * media, 3D, printer marks and watermarks (ISO 32000-2 §12.5.6), which Acrobat keeps out of Comments.
 */
const SKIP = new Set(['Widget', 'Link', 'Popup', 'Screen', 'Movie', 'RichMedia', '3D', 'PrinterMark', 'TrapNet', 'Watermark'])

const TEXT_MARKS = new Set<string>(['highlight', 'underline', 'strikeout'])

const boxOf = (q: mupdf.Quad): Box => [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])]

function hex(c: number[]): string {
  if (c.length === 1) c = [c[0]!, c[0]!, c[0]!]
  if (c.length === 4) c = [1 - Math.min(1, c[0]! + c[3]!), 1 - Math.min(1, c[1]! + c[3]!), 1 - Math.min(1, c[2]! + c[3]!)]
  if (c.length !== 3) return '#000000'
  return `#${c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`
}

function kindOf(annot: mupdf.PDFAnnotation): MarkupKind | 'other' {
  const type = annot.getType()
  if (type === 'Line') {
    try {
      const { start, end } = annot.getLineEndingStyles()
      if ((start && start !== 'None') || (end && end !== 'None')) return 'arrow'
    } catch {
      /* no endings: a line */
    }
  }
  if (type === 'FreeText') {
    try {
      if (annot.getIntent() === 'FreeTextCallout') return 'callout'
    } catch {
      /* no intent: a text box */
    }
  }
  return TYPES[type] ?? 'other'
}

/** A text value of a dictionary, '' when it is not one. */
function textOf(obj: mupdf.PDFObject, key: string): string {
  const v = obj.get(key)
  return v.isString() ? v.asString() : v.isName() ? v.asName() : ''
}

/** Who an annotation answers (/IRT) and the review state it sets (§82). */
function thread(obj: mupdf.PDFObject): Pick<MarkupInfo, 'id' | 'replyTo' | 'state'> {
  const out: Pick<MarkupInfo, 'id' | 'replyTo' | 'state'> = { id: Math.max(0, numOf(obj)) }
  try {
    const irt = obj.get('IRT')
    if (irt.isIndirect()) out.replyTo = irt.asIndirect()
    const state = textOf(obj, 'State')
    if (state && out.replyTo) out.state = state
  } catch {
    /* a damaged annotation: no thread */
  }
  return out
}

/**
 * A comment's text with its line breaks. Acrobat saves them as CR ("first\r\rsecond"), which
 * MuPDF's getContents drops and a web page does not break on: read /Contents and use LF.
 */
export function commentText(annot: mupdf.PDFAnnotation): string {
  const raw = annot.getObject().get('Contents')
  const text = raw.isString() ? raw.asString() : annot.getContents()
  return text.replace(/\r\n?/g, '\n')
}

export function pageMarkups(doc: PdfDoc, pageIndex: number): MarkupInfo[] {
  const page = doc.loadPage(pageIndex) as mupdf.PDFPage
  try {
    const out: MarkupInfo[] = []
    page.getAnnotations().forEach((annot, index) => {
      if (SKIP.has(annot.getType())) return
      const b = annot.getBounds()
      const kind = kindOf(annot)
      let colour = '#000000'
      try {
        colour = hex(annot.getColor() as number[])
      } catch {
        /* no colour */
      }
      const safe = <T,>(get: () => T, fallback: T): T => {
        try {
          return get()
        } catch {
          return fallback
        }
      }
      out.push({
        index,
        kind,
        box: [b[0], b[1], b[2], b[3]],
        colour,
        movable: kind !== 'highlight' && kind !== 'underline' && kind !== 'strikeout' && kind !== 'other' && !safe(() => isLocked(annot.getObject()), false),
        ...(TEXT_MARKS.has(kind) ? { lines: safe(() => annot.getQuadPoints().map(boxOf), []) } : {}),
        text: safe(() => commentText(annot), ''),
        author: safe(() => annot.getAuthor(), ''),
        // No /M: unknown (MuPDF answers 1970 for it, which showed as "20,000 days ago").
        modified: safe(() => (annot.getObject().get('M').isNull() ? 0 : Math.max(0, annot.getModificationDate().getTime() || 0)), 0),
        ...thread(annot.getObject())
      })
    })
    return out
  } finally {
    free(page)
  }
}

function withPage<T>(bytes: Uint8Array, pageIndex: number, password: string | undefined, fn: (doc: PdfDoc, page: mupdf.PDFPage) => T): { bytes: Uint8Array; value: T } {
  const doc = openPdf(bytes, password)
  try {
    if (pageIndex < 0 || pageIndex >= doc.countPages()) throw new PdfError('bad-arguments', 'No such page.')
    const page = doc.loadPage(pageIndex) as mupdf.PDFPage
    try {
      const value = fn(doc, page)
      return { bytes: saveBytes(doc), value }
    } finally {
      free(page)
    }
  } finally {
    free(doc)
  }
}

/** Whether a line runs straight across the page as shown, so that a box holds it and nothing else. */
function level(line: TextLine): boolean {
  const middles = line.glyphs.filter((g) => g.width >= 0.01).map((g) => (g.box[1] + g.box[3]) / 2)
  return Math.max(...middles) - Math.min(...middles) < (line.box[3] - line.box[1]) * 0.3
}

/**
 * Exactly the letters the selection shows (§161). MuPDF's own answer began one letter late when the
 * drag began past the middle of a letter, and it counts Arabic-Indic digits from right to left
 * (numbers.ts), so from a word to the end of the number beside it left most of its digits out. Null
 * for text at an angle, or with an end of the drag away from any text: MuPDF decides those.
 */
function selectedQuads(lines: TextLine[], from: Point, to: Point): mupdf.Quad[] | null {
  const range = selectRange(lines, from, to)
  if (!range) return null
  const chosen = lines.slice(range.la, range.lb + 1).filter((l) => l.glyphs.length)
  const on = ([x, y]: Point): boolean => chosen.some(({ box: b }) => x >= b[0] - 12 && x <= b[2] + 12 && y >= b[1] - 1 && y <= b[3] + 1)
  if (!chosen.every(level) || !on(from) || !on(to)) return null
  const boxes = selectText(lines, from, to)?.boxes ?? []
  return boxes.length ? boxes.map(([x0, y0, x1, y1]) => [x0, y0, x1, y0, x0, y1, x1, y1]) : null
}

/** The quads of the text between two points, one per line, as a selection takes it. */
function textQuads(doc: PdfDoc, pageIndex: number, page: mupdf.PDFPage, from: Point, to: Point): mupdf.Quad[] {
  const selected = selectedQuads(extractLines(doc, pageIndex), from, to)
  if (selected) return selected
  const stext = page.toStructuredText('preserve-whitespace')
  try {
    const quads = stext.highlight(from, to, 5000)
    if (quads.length > 0) return quads
    // A drag that ran just between two lines: take the nearest line, as Acrobat does.
    const lines: Box[] = []
    stext.walk({
      beginLine(bbox: mupdf.Rect) {
        // Horizontal lines only: a diagonal watermark's box would swallow the page.
        if (bbox[3] - bbox[1] < 72) lines.push([bbox[0], bbox[1], bbox[2], bbox[3]])
      }
    })
    const snap = (p: Point): Point => {
      let best: { d: number; line: Box } | null = null
      for (const line of lines) {
        if (p[0] < line[0] - 12 || p[0] > line[2] + 12) continue
        const h = line[3] - line[1]
        const d = p[1] < line[1] ? line[1] - p[1] : p[1] > line[3] ? p[1] - line[3] : 0
        if (d <= h * 0.75 && (!best || d < best.d)) best = { d, line }
      }
      return best ? [p[0], (best.line[1] + best.line[3]) / 2] : p
    }
    return stext.highlight(snap(from), snap(to), 5000)
  } finally {
    free(stext)
  }
}

/**
 * Where a note's /Rect goes so its icon shows with its top-left corner at `at`. Readers draw a
 * note's icon upright and unscaled from the top-left corner of /Rect in PDF space (Text
 * annotations behave as if NoRotate and NoZoom were set, PDF 32000 §12.5.6.4). On a turned page
 * (/Rotate) that corner is not the one shown top-left, so the icon landed away from the click.
 */
function noteRect(page: mupdf.PDFPage, at: Point, size = 20): Box {
  const [a, b, c, d, e, f] = page.getTransform()
  const det = a * d - b * c
  const px = (d * (at[0] - e) - c * (at[1] - f)) / det
  const py = (-b * (at[0] - e) + a * (at[1] - f)) / det
  const shown = ([x, y]: Point): Point => [a * x + c * y + e, b * x + d * y + f]
  const corners = [shown([px, py]), shown([px + size, py]), shown([px, py - size]), shown([px + size, py - size])]
  const xs = corners.map((p) => p[0])
  const ys = corners.map((p) => p[1])
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

function stamp(annot: mupdf.PDFAnnotation, opacity: number | undefined, author: string = BRAND.name): void {
  annot.setAuthor(author || BRAND.name)
  annot.setCreationDate(new Date())
  annot.setModificationDate(new Date())
  if (opacity !== undefined && opacity < 1) annot.setOpacity(opacity)
  annot.update()
}

/**
 * MuPDF draws a highlight with round ends that reach beyond its text, so two side by side showed a dark
 * edge where they met. Drawn here with straight ends, in MuPDF's own appearance (its colour, opacity
 * and blending stay). Called after `update()`, which writes that appearance.
 */
function straightEnds(annot: mupdf.PDFAnnotation): void {
  if (annot.getType() !== 'Highlight') return
  const object = annot.getObject()
  const appearance = object.get('AP').get('N')
  const points = object.get('QuadPoints')
  if (!appearance.isStream() || !points.isArray()) return
  const buffer = appearance.readStream()
  const drawn = buffer.asString()
  free(buffer)
  // What MuPDF writes: "/H gs", the colour, then a shape of curves for each line and one "f".
  const setup = /^([^]*?\s(?:g|rg|k)\s)[-\d.]+ [-\d.]+ m\s/.exec(drawn)?.[1]
  if (!setup) return
  let shapes = ''
  for (let i = 0; i + 7 < points.length; i += 8) {
    const n = Array.from({ length: 8 }, (_, k) => points.get(i + k).asNumber().toFixed(3))
    shapes += `${n[4]} ${n[5]} m ${n[0]} ${n[1]} l ${n[2]} ${n[3]} l ${n[6]} ${n[7]} l h f\n`
  }
  appearance.writeStream(setup + shapes)
}

/** Whether anyone wrote on it or answered it: such a mark is not dropped because its text is marked again. */
function hasComment(doc: PdfDoc, annot: mupdf.PDFAnnotation): boolean {
  if (commentText(annot)) return true
  const n = numOf(annot.getObject())
  if (n < 0) return false
  for (let p = 0; p < doc.countPages(); p++) {
    const annots = doc.findPage(p).get('Annots')
    if (annots.isArray()) for (let i = 0; i < annots.length; i++) if (annots.get(i).isDictionary() && numOf(annots.get(i).get('IRT')) === n) return true
  }
  return false
}

/** Marks text, or takes its marks off, so that marks of one kind never lie on top of each other. */
function markText(doc: PdfDoc, pageIndex: number, page: mupdf.PDFPage, quads: mupdf.Quad[], markup: TextMarkup, author?: string): boolean {
  const { kind, colour } = markup
  const wanted = hex(colour)
  // The space between two words is no mark of its own once the words beside it have lost theirs.
  const letters = extractLines(doc, pageIndex).flatMap((l) => l.glyphs.filter((g) => g.c.trim() && g.width >= 0.01).map((g): Point => [(g.box[0] + g.box[2]) / 2, (g.box[1] + g.box[3]) / 2]))
  const holds = (piece: mupdf.Quad): boolean => {
    const b = boxOf(piece)
    return letters.some(([x, y]) => x > b[0] && x < b[2] && y > b[1] && y < b[3])
  }
  const near = (a: string): boolean => [1, 3, 5].every((i) => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(wanted.slice(i, i + 2), 16)) <= 2)
  const there = page
    .getAnnotations()
    .filter((a) => (markup.mode === 'remove' ? TEXT_MARKS.has(kindOf(a)) : kindOf(a) === kind))
    .map((annot) => ({ annot, quads: annot.getQuadPoints(), same: near(hex(annot.getColor() as number[])), locked: isLocked(annot.getObject()) }))
    .filter((m) => m.quads.some((q) => quads.some((n) => sameLine(q, n))))
  const removing = markup.mode === 'remove' || (markup.mode === 'toggle' && covered(quads, there.filter((m) => m.same).flatMap((m) => m.quads), holds))
  const change = (annot: mupdf.PDFAnnotation, next: mupdf.Quad[]): void => {
    annot.setQuadPoints(next)
    annot.setModificationDate(new Date())
    annot.update()
    straightEnds(annot)
  }
  const drop = (annot: mupdf.PDFAnnotation): void => deleteWithReplies(doc, page, annot)

  if (removing) {
    for (const m of there) {
      if (markup.mode === 'toggle' && !m.same) continue
      refuseLocked(m.annot)
      const left = without(m.quads, quads, holds)
      if (left.length) change(m.annot, left)
      else drop(m.annot)
    }
    return there.length > 0
  }

  // One mark takes the new text in: one of this colour beside or under it, or one whose comment would go.
  let host: mupdf.PDFAnnotation | null = null
  let all = quads
  const spare: mupdf.PDFAnnotation[] = []
  for (const m of [...there].sort((a, b) => Number(b.same) - Number(a.same))) {
    if (m.locked) continue
    const left = m.same ? [] : without(m.quads, quads, holds)
    if (left.length) {
      change(m.annot, left)
      continue
    }
    const written = hasComment(doc, m.annot)
    if (written && host) continue
    if (m.same) all = joined(all, m.quads)
    if (written || (m.same && !host)) {
      if (host) spare.push(host)
      host = m.annot
    } else spare.push(m.annot)
  }
  for (const annot of spare) drop(annot)
  if (host) {
    host.setColor(colour)
    change(host, all)
    return true
  }
  const annot = page.createAnnotation(kind === 'highlight' ? 'Highlight' : kind === 'underline' ? 'Underline' : 'StrikeOut')
  annot.setColor(colour)
  annot.setQuadPoints(all)
  stamp(annot, markup.opacity, author)
  straightEnds(annot)
  return true
}

/** Adds one piece of markup. Returns false as `added` when a text markup found no text. */
export function addMarkup(bytes: Uint8Array, pageIndex: number, markup: Markup, password?: string, author?: string): { bytes: Uint8Array; added: boolean } {
  const r = withPage(bytes, pageIndex, password, (doc, page) => {
    switch (markup.kind) {
      case 'highlight':
      case 'underline':
      case 'strikeout': {
        const quads = textQuads(doc, pageIndex, page, markup.from, markup.to)
        if (quads.length === 0) return false
        return markText(doc, pageIndex, page, quads, markup, author)
      }
      case 'ink': {
        const strokes = markup.strokes.filter((s) => s.length > 0)
        if (strokes.length === 0) return false
        const annot = page.createAnnotation('Ink')
        annot.setColor(markup.colour)
        annot.setBorderWidth(markup.width / pageUnit(page))
        // A single click is a dot: a stroke needs two points to be drawn. Longer strokes are
        // stored as the smooth curve through their points: MuPDF and other readers join the
        // listed points with straight lines (§82).
        annot.setInkList(strokes.map((s) => (s.length === 1 ? [s[0]!, [s[0]![0] + 0.01, s[0]![1] + 0.01] as Point] : smoothStroke(s))))
        stamp(annot, markup.opacity, author)
        return true
      }
      case 'rect':
      case 'ellipse': {
        const annot = page.createAnnotation(markup.kind === 'rect' ? 'Square' : 'Circle')
        annot.setRect(markup.rect)
        annot.setColor(markup.colour)
        annot.setBorderWidth(markup.width / pageUnit(page))
        if (markup.fill) annot.setInteriorColor(markup.fill)
        stamp(annot, markup.opacity, author)
        return true
      }
      case 'note': {
        const annot = page.createAnnotation('Text')
        annot.setRect(noteRect(page, markup.at))
        annot.setIcon('Comment')
        annot.setColor(markup.colour)
        if (markup.text) annot.setContents(markup.text)
        stamp(annot, undefined, author)
        return true
      }
      case 'line':
      case 'arrow': {
        const annot = page.createAnnotation('Line')
        annot.setLine(markup.from, markup.to)
        annot.setColor(markup.colour)
        annot.setBorderWidth(markup.width / pageUnit(page))
        if (markup.kind === 'arrow') annot.setLineEndingStyles('None', 'OpenArrow')
        stamp(annot, markup.opacity, author)
        return true
      }
    }
  })
  return { bytes: r.bytes, added: r.value }
}

/** Finds the annotation the interface means: at `index`, and still where it was shown. */
function find(page: mupdf.PDFPage, index: number, box: Box): mupdf.PDFAnnotation {
  const annot = page.getAnnotations()[index]
  if (annot) {
    const b = annot.getBounds()
    if (b.every((v, i) => Math.abs(v - box[i]!) < 1.5)) return annot
  }
  throw new PdfError('bad-arguments', 'That markup is no longer there.')
}

/** The annotation flag Locked (ISO 32000-2 §12.5.3, bit 8): not to be deleted, moved or changed. */
const LOCKED = 128

function isLocked(annot: mupdf.PDFObject): boolean {
  const flags = annot.get('F')
  return flags.isNumber() && (flags.asNumber() & LOCKED) !== 0
}

/**
 * A comment its author locked stays as it is, as in Acrobat (docs/decisions.md §160). Only here,
 * where a person changes a comment: redaction still takes a locked one that lies under a mark.
 */
function refuseLocked(annot: mupdf.PDFAnnotation): void {
  if (isLocked(annot.getObject())) throw Object.assign(new PdfError('unsupported', 'This comment is locked, so it cannot be changed or deleted.'), { key: 'error.markupLocked' })
}

/** How many locked comments the document has (their pop-ups aside). */
function lockedCount(doc: PdfDoc): number {
  let n = 0
  for (let p = 0; p < doc.countPages(); p++) {
    const annots = doc.findPage(p).get('Annots')
    if (!annots.isArray()) continue
    for (let i = 0; i < annots.length; i++) {
      const annot = annots.get(i)
      const subtype = annot.isDictionary() ? annot.get('Subtype') : null
      if (subtype && !(subtype.isName() && subtype.asName() === 'Popup') && isLocked(annot)) n++
    }
  }
  return n
}

const numOf = (o: mupdf.PDFObject): number => (o.isIndirect() ? o.asIndirect() : -1)

/**
 * Whether the annotation is a reply at all: its chain of /IRT leads to a comment, as the panel
 * reads it (`commentThreads`). Two comments whose /IRT entries point at each other, or any other
 * loop, have no comment at their head; each is shown as a comment of its own, so removing one
 * must leave the others where they are (§101). Bounded, so a long or looping chain ends.
 */
function isReply(item: mupdf.PDFObject): boolean {
  const seen = new Set<number>([numOf(item)])
  let at = item
  for (let k = 0; k < 256; k++) {
    let next: mupdf.PDFObject
    try {
      next = at.get('IRT')
    } catch {
      return false
    }
    if (!next.isDictionary()) return k > 0
    const n = numOf(next)
    if (n < 0 || seen.has(n)) return false
    seen.add(n)
    at = next
  }
  return false
}

/**
 * Takes annotations off a page (`page` is the page object), with what belongs to them, as
 * Acrobat does (A4): their pop-ups, and every reply (/IRT), replies to replies included, with
 * the replies' pop-ups. Returns the object numbers removed. Widgets are taken off the page
 * only; their fields are the caller's business.
 */
export function removeAnnotationObjects(page: mupdf.PDFObject, targets: Iterable<number>): Set<number> {
  // A set is added to in place (removeThreads collects across pages).
  const gone = targets instanceof Set ? (targets as Set<number>) : new Set<number>([...targets].filter((n) => n > 0))
  const annots = page.get('Annots')
  if (!annots.isArray()) return gone
  const items = Array.from({ length: annots.length }, (_, i) => annots.get(i))
  const ref = (o: mupdf.PDFObject, key: string): number => {
    try {
      return numOf(o.get(key))
    } catch {
      return -1
    }
  }
  /**
   * Entries written as a dictionary of their own, with no object number: they are taken off by
   * their place in the array, since nothing can point at them. A reply written that way used to
   * be left behind, and its /IRT then kept the comment it answered — its text included — in the
   * saved file, while the page looked clean (§102).
   */
  const doomed = new Set<number>()
  /** Whether what the entry belongs to has gone: the comment it answers, or its pop-up's note. */
  const belongsToGone = (item: mupdf.PDFObject): boolean => {
    const subtype = item.get('Subtype')
    const popup = subtype.isName() && subtype.asName() === 'Popup'
    // (Only a pop-up's /Parent is an annotation.)
    return (isReply(item) && gone.has(ref(item, 'IRT'))) || (popup && gone.has(ref(item, 'Parent')))
  }
  for (let changed = true; changed; ) {
    changed = false
    for (const [i, item] of items.entries()) {
      const n = numOf(item)
      if (n < 0) {
        if (doomed.has(i) || !belongsToGone(item)) continue
        doomed.add(i)
        changed = true
        const popup = ref(item, 'Popup')
        if (popup > 0 && !gone.has(popup)) gone.add(popup)
      } else if (gone.has(n)) {
        const popup = ref(item, 'Popup')
        if (popup > 0 && !gone.has(popup)) {
          gone.add(popup)
          changed = true
        }
      } else if (belongsToGone(item)) {
        gone.add(n)
        changed = true
      }
    }
  }
  for (let i = annots.length - 1; i >= 0; i--) if (doomed.has(i) || gone.has(numOf(annots.get(i)))) annots.delete(i)
  return gone
}

/**
 * The same across the whole document (§82): a reply or a review state may sit on
 * another page than the comment it answers (Acrobat keeps them with the comment, but files made
 * elsewhere, and pages moved later, do not). Pages are gone over until nothing more is found.
 */
export function removeThreads(doc: PdfDoc, targets: Iterable<number>): Set<number> {
  const gone = new Set<number>([...targets].filter((n) => n > 0))
  const pages = Array.from({ length: doc.countPages() }, (_, i) => doc.findPage(i))
  for (let size = -1; size !== gone.size; ) {
    size = gone.size
    for (const page of pages) removeAnnotationObjects(page, gone)
  }
  return gone
}

export function removeMarkup(bytes: Uint8Array, pageIndex: number, index: number, box: Box, password?: string): Uint8Array {
  return withPage(bytes, pageIndex, password, (doc, page) => {
    const annot = find(page, index, box)
    refuseLocked(annot)
    deleteWithReplies(doc, page, annot)
  }).bytes
}

/** Its replies go with it: with a locked one among them nothing is deleted (the caller then saves nothing). */
function deleteWithReplies(doc: PdfDoc, page: mupdf.PDFPage, annot: mupdf.PDFAnnotation): void {
  const n = numOf(annot.getObject())
  if (n < 0) {
    page.deleteAnnotation(annot)
    return
  }
  const locked = lockedCount(doc)
  removeThreads(doc, [n])
  if (lockedCount(doc) < locked) throw Object.assign(new PdfError('unsupported', 'This comment has a locked reply, so it cannot be deleted.'), { key: 'error.replyLocked' })
}

/** Changes the colour of a piece of markup, or the text of its comment. */
export async function reviseMarkup(bytes: Uint8Array, pageIndex: number, index: number, box: Box, change: { colour?: Rgb; text?: string }, password?: string): Promise<Uint8Array> {
  const doc = openPdf(bytes, password)
  try {
    const page = doc.loadPage(pageIndex) as mupdf.PDFPage
    try {
      const annot = find(page, index, box)
      refuseLocked(annot)
      if (recalled(annot)) {
        // Our own drawing (stamp, text box, callout): MuPDF's setters would make it draw its own
        // at save, so the text, date and drawing are written directly.
        if (change.text !== undefined) annot.getObject().put('Contents', doc.newString(change.text))
        touch(doc, annot)
        await reviseDrawn(doc, page, annot, change)
      } else if (annot.getType() === 'FreeText') {
        // Another program's text box: drawn by us from now on (MuPDF's drawing blanks Arabic).
        touch(doc, annot)
        await adoptFreeText(doc, page, annot, change)
      } else {
        // No text means no /Contents: some readers show a note mark for an empty one (Acrobat writes none).
        if (change.text) annot.setContents(change.text)
        else if (change.text === '') annot.getObject().delete('Contents')
        annot.setModificationDate(new Date())
        if (change.colour) annot.setColor(change.colour)
        annot.update()
        straightEnds(annot)
      }
      return saveBytes(doc)
    } finally {
      free(page)
    }
  } finally {
    free(doc)
  }
}

/** Moves a shape, line or pen stroke by (dx, dy) points. */
export function moveMarkup(bytes: Uint8Array, pageIndex: number, index: number, box: Box, dx: number, dy: number, password?: string): Uint8Array {
  return withPage(bytes, pageIndex, password, (doc, page) => {
    const annot = find(page, index, box)
    refuseLocked(annot)
    if (recalled(annot) || annot.getType() === 'Stamp' || annot.getType() === 'FreeText') {
      moveDrawn(doc, page, annot, dx, dy)
      touch(doc, annot)
      return
    }
    const shift = (p: Point): Point => [p[0] + dx, p[1] + dy]
    const type = annot.getType()
    if (type === 'Ink') annot.setInkList(annot.getInkList().map((s) => s.map((p) => shift(p as Point))))
    else if (type === 'Line') {
      const [a, b] = annot.getLine() as Point[]
      annot.setLine(shift(a!), shift(b!))
    } else if (type === 'Square' || type === 'Circle' || type === 'Text') {
      const r = annot.getRect()
      annot.setRect([r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy])
    } else throw new PdfError('unsupported', 'This markup cannot be moved.')
    annot.setModificationDate(new Date())
    annot.update()
  }).bytes
}
