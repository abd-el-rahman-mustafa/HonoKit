import { tokens, type Token } from './contentfix'
import { free, mupdf, type PdfDoc } from './mupdf'
import { contentOf } from './stamp'

/**
 * Keeps text set at an angle (a watermark across the page) whole while level text under or over it
 * is taken out. MuPDF's removal takes every letter it finds in the band of a line, whatever its
 * direction: reformatting a page left "L 2026" of "CONFIDENTIAL 2026".
 *
 * While the removal runs, angled text is out of its reach: its position is moved far off the page,
 * and a form that holds nothing but angled text (how most programs write a watermark) is swapped for
 * a stand-in picture. After it, positions are moved back and the form, the same object as before,
 * takes its place again. So it stays real text, in its own place in the drawing order, with its own
 * transparency. The page is checked after, letter by letter (`slantedKept`).
 *
 * New words are drawn after everything else on the page. A watermark lying over the old words must
 * lie over the new ones too, so a "place" is kept just before it for them (`Place`).
 *
 * Only what the edits remove is treated so. A redaction mark and Erase area still take everything.
 */

type Box = [number, number, number, number]
type Matrix = [number, number, number, number, number, number]

/** A point of the page's drawing order where an overlay can be drawn. */
export interface Place {
  /** The stand-in drawn there: it becomes the overlay's form. */
  object: mupdf.PDFObject
  /** From the displayed page (y down) to the coordinates in force there. */
  matrix: Matrix
  /** How many forms deep it lies. */
  depth: number
}

export interface Around {
  /** Whether angled letters cross each group of lines. */
  crossed: boolean[]
  /** The place each group's new words go to: null = on top of the page, as always. */
  places: Array<number | null>
  /** Groups whose new words cannot be put under what lies over them now: to be left as they are. */
  stuck: boolean[]
  /** The angled letters, for `slantedKept`. */
  letters: Letter[]
}

interface Letter {
  slanted: boolean
  /** Text nobody sees (the words under a scan). */
  hidden: boolean
  /** What is drawn and how: the letter, its colour and its transparency. */
  key: string
  m: Matrix
  box: Box
  /** Its turn in the drawing order. */
  at: number
}

/** A page this module cannot follow: nothing is held, and what angled text crosses is left alone. */
class Unreadable extends Error {}

const FORM_DEPTH = 8
/** A place's stand-in is told from the page's own pictures by its size: 1 by this and its number. */
const PLACE_HEIGHT = 100_000
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]
const SHOWS = new Set(['Tj', 'TJ', "'", '"'])
const PAINTS = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n'])

const times = (a: Matrix, b: Matrix): Matrix => mupdf.Matrix.concat(a, b) as Matrix
const meets = (a: Box, b: Box): boolean => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]
const num = (v: number): string => String(+v.toFixed(5))

/** Not level on the displayed page: the measure `styledLines` uses for `horizontal`. */
function isSlanted(m: Matrix): boolean {
  const length = Math.hypot(m[0], m[1])
  return length > 0 && Math.abs(m[1] / length) >= 0.01
}

// --- walking a page's content ----------------------------------------------------------------------

type Mode =
  | { kind: 'look' }
  /** Move angled text away, or only mark every place before it (`shift` 0). `places`: those wanted, or all. */
  | { kind: 'hold'; shift: number; places: Set<number> | 'all' }
  | { kind: 'release'; shift: number; held: Map<number, mupdf.PDFObject> }

interface Walked {
  text: string
  changed: boolean
  /** Entries to add to the resources, or to point elsewhere. */
  xobjects: Map<string, mupdf.PDFObject>
  slanted: boolean
  level: boolean
}

class Walk {
  readonly held = new Map<number, mupdf.PDFObject>()
  readonly places = new Map<number, Place>()
  /** Objects made on the way, to be dropped again when the walk was only for looking. */
  readonly made: number[] = []
  private counter = 0
  private names = 0

  constructor(
    private readonly doc: PdfDoc,
    private readonly page: Box,
    private readonly mode: Mode
  ) {}

  stream(source: string, resources: mupdf.PDFObject, base: Matrix, bounds: Box | null, depth: number, mode: Mode = this.mode): Walked {
    if (depth > FORM_DEPTH) throw new Unreadable()
    const edits: Array<{ start: number; end: number; text: string }> = []
    const xobjects = new Map<string, mupdf.PDFObject>()
    const seen = { slanted: false, level: false }
    let ctm = base
    // The clip as a box on the page; null when it is not a plain rectangle.
    let clip = bounds
    const stack: Array<{ ctm: Matrix; clip: Box | null; start: number; placed: boolean }> = []
    let points: Array<[number, number]> = []
    let plain = true
    let clipping = false
    let text: { start: number; shown: boolean; moved: boolean; placed: boolean; marks: number; clips: boolean; slanted: boolean } | null = null
    let operands: Token[] = []

    const numbers = (count: number): number[] => {
      const last = operands.slice(-count)
      if (last.length < count || last.some((t) => t.kind !== 'number')) throw new Unreadable()
      return last.map((t) => Number(t.value))
    }
    const point = (x: number, y: number): void => {
      points.push([x * ctm[0] + y * ctm[2] + ctm[4], x * ctm[1] + y * ctm[3] + ctm[5]])
    }
    /** What moves text by the shift, sideways on the displayed page, in the coordinates in force. */
    const away = (shift: number): [number, number] => {
      const det = ctm[0] * ctm[3] - ctm[1] * ctm[2]
      if (Math.abs(det) < 1e-9) throw new Unreadable()
      return [(shift * ctm[3]) / det, (-shift * ctm[1]) / det]
    }
    const [x0, y0, x1, y1] = this.page
    const whole = (c: Box | null): boolean => !!c && c[0] <= x0 + 20 && c[1] <= y0 + 20 && c[2] >= x1 - 20 && c[3] >= y1 - 20
    /**
     * A place at `at`, if it is wanted. Where the page is cropped to less than itself (many programs
     * crop each piece of text), it goes before the q that opened the cropped part.
     */
    const place = (at: number, before = '', after = ''): void => {
      if (mode.kind !== 'hold') return
      if (whole(clip)) return mark(at, ctm, before, after)
      if (before) return
      const open = [...stack].reverse().find((s) => whole(s.clip))
      if (!open || open.placed) return
      open.placed = true
      mark(open.start, open.ctm)
    }
    const mark = (at: number, ctm: Matrix, before = '', after = ''): void => {
      if (mode.kind !== 'hold') return
      const det = ctm[0] * ctm[3] - ctm[1] * ctm[2]
      if (Math.abs(det) < 1e-9) return
      const n = ++this.counter
      if (mode.places !== 'all' && !mode.places.has(n)) return
      const object = this.standIn(PLACE_HEIGHT + n)
      this.places.set(n, { object, matrix: mupdf.Matrix.invert(ctm) as Matrix, depth })
      const name = this.fresh(resources, 'HonoPlace')
      xobjects.set(name, object)
      edits.push({ start: at, end: at, text: `${before}/${name} Do ${after}` })
    }

    for (const t of tokens(source)) {
      if (t.kind !== 'op') {
        operands.push(t)
        continue
      }
      const v = t.value
      if (v === 'true' || v === 'false' || v === 'null') {
        operands.push(t)
        continue
      }
      if (v === 'q') stack.push({ ctm, clip, start: t.start, placed: false })
      else if (v === 'Q') ({ ctm, clip } = stack.pop() ?? { ctm, clip })
      else if (v === 'cm') {
        if (text) throw new Unreadable()
        ctm = times(numbers(6) as Matrix, ctm)
      } else if (v === 'm' || v === 'l') {
        if (v === 'm' && points.length > 0) plain = false
        const [x, y] = numbers(2) as [number, number]
        point(x, y)
      } else if (v === 're') {
        if (points.length > 0) plain = false
        const [x, y, w, h] = numbers(4) as [number, number, number, number]
        for (const [px, py] of [[x, y], [x + w, y], [x + w, y + h], [x, y + h]] as const) point(px, py)
      } else if (v === 'c' || v === 'v' || v === 'y') plain = false
      else if (v === 'W' || v === 'W*') clipping = true
      else if (PAINTS.has(v)) {
        if (clipping) clip = clip && plain ? cut(clip, rectangle(points)) : null
        points = []
        plain = true
        clipping = false
      } else if (v === 'BT') {
        text = { start: t.start, shown: false, moved: false, placed: false, marks: 0, clips: false, slanted: isSlanted(ctm) }
        if (text.slanted && mode.kind === 'hold') {
          place(t.start)
          text.placed = true
          if (mode.shift) edits.push({ start: t.end, end: t.end, text: ` 1 0 0 1 ${away(mode.shift).map(num).join(' ')} Tm ` })
        }
      } else if (v === 'ET') text = null
      else if (v === 'BDC' || v === 'BMC') {
        if (text) text.marks++
      } else if (v === 'EMC') {
        if (text) text.marks--
      } else if (v === 'Tr') {
        if (text && numbers(1)[0]! >= 4) text.clips = true
      } else if (v === 'Tm') {
        const m = numbers(6) as Matrix
        if (!text) throw new Unreadable()
        text.slanted = isSlanted(times(m, ctm))
        text.moved = true
        if (text.slanted) {
          const first = operands[operands.length - 6]!
          if (mode.kind === 'hold') {
            if (!text.shown) {
              if (!text.placed) place(text.start)
              text.placed = true
            } else if (text.marks === 0 && !text.clips) place(first.start, 'ET ', 'BT ')
          }
          if (mode.kind !== 'look' && mode.shift) {
            const [dx, dy] = away(mode.kind === 'hold' ? mode.shift : -mode.shift)
            edits.push({ start: first.start, end: t.start, text: `${operands.slice(-6, -2).map((o) => o.value).join(' ')} ${num(m[4] + dx)} ${num(m[5] + dy)} ` })
          }
        }
      } else if (v === 'Td' || v === 'TD') {
        const [x, y] = numbers(2) as [number, number]
        // MuPDF writes a block's first Tm as a move when it only moves: the shift is in it.
        if (text && !text.moved && text.slanted && mode.kind === 'release') {
          const [dx, dy] = away(-mode.shift)
          edits.push({ start: operands[operands.length - 2]!.start, end: t.end, text: `${num(x + dx)} ${num(y + dy)} Td` })
        }
        if (text) text.moved = true
      } else if (SHOWS.has(v)) {
        if (text) text.shown = true
        if (text?.slanted) seen.slanted = true
        else seen.level = true
      } else if (v === 'Do') {
        const name = operands[operands.length - 1]
        if (name?.value.startsWith('/')) this.form(name, resources, { ctm, clip, inText: !!text, depth, mode }, { edits, xobjects, seen, place })
      }
      operands = []
    }

    let out = ''
    let at = 0
    for (const e of edits.map((e, i) => ({ ...e, i })).sort((a, b) => a.start - b.start || a.i - b.i)) {
      out += source.slice(at, e.start) + e.text
      at = Math.max(at, e.end)
    }
    return { text: out + source.slice(at), changed: edits.length > 0 || xobjects.size > 0, xobjects, ...seen }
  }

  /** A form the content draws: held whole, followed into, or left. */
  private form(
    name: Token,
    resources: mupdf.PDFObject,
    at: { ctm: Matrix; clip: Box | null; inText: boolean; depth: number; mode: Mode },
    out: { edits: Array<{ start: number; end: number; text: string }>; xobjects: Map<string, mupdf.PDFObject>; seen: { slanted: boolean; level: boolean }; place: (at: number) => void }
  ): void {
    const { mode } = at
    const found = entry(resources, 'XObject')?.get(name.value.slice(1))
    if (!found || !found.isStream()) return
    if (mode.kind === 'release' && found.isIndirect()) {
      const own = mode.held.get(found.asIndirect())
      if (own) {
        out.xobjects.set(name.value.slice(1), own)
        return
      }
    }
    const subtype = found.get('Subtype')
    if (!subtype.isName() || subtype.asName() !== 'Form') return
    const matrix = numbersOf(found.get('Matrix'), 6) as Matrix | null
    const ctm = times(matrix ?? IDENTITY, at.ctm)
    const bbox = numbersOf(found.get('BBox'), 4) as Box | null
    const corners = bbox ? ([[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]] as const).map(([x, y]): [number, number] => [x * ctm[0] + y * ctm[2] + ctm[4], x * ctm[1] + y * ctm[3] + ctm[5]]) : []
    const clip = at.clip && cut(at.clip, rectangle(corners))
    const own = found.get('Resources')
    const inner = own.isDictionary() ? own : resources
    const source = textOf(found)
    const look = this.stream(source, inner, ctm, clip, at.depth + 1, { kind: 'look' })
    out.seen.slanted ||= look.slanted
    out.seen.level ||= look.level
    if (mode.kind === 'look' || !look.slanted) return
    if (mode.kind === 'release') {
      const walked = this.stream(source, inner, ctm, clip, at.depth + 1)
      if (!walked.changed) return
      // The removal's own copy for this page, or ours: never a form drawn elsewhere.
      if (walked.xobjects.size > 0) found.put('Resources', this.extended(inner, walked.xobjects))
      found.writeStream(Buffer.from(walked.text, 'latin1'))
      return
    }
    if (!at.inText) out.place(name.start)
    let instead: mupdf.PDFObject
    if (!look.level) {
      if (!mode.shift) return
      instead = this.standIn(1)
      this.held.set(instead.asIndirect(), found)
    } else {
      const walked = this.stream(source, inner, ctm, clip, at.depth + 1)
      if (!walked.changed) return
      const dict = this.doc.newDictionary()
      found.resolve().forEach((value, key) => {
        if (!['Length', 'Filter', 'DecodeParms'].includes(String(key))) dict.put(String(key), value)
      })
      dict.put('Resources', walked.xobjects.size > 0 ? this.extended(inner, walked.xobjects) : inner)
      instead = this.doc.addStream(Buffer.from(walked.text, 'latin1'), dict)
      this.made.push(instead.asIndirect())
    }
    const key = this.fresh(resources, 'HonoHeld')
    out.xobjects.set(key, instead)
    out.edits.push({ start: name.start, end: name.end, text: `/${key}` })
  }

  /** The resources with these XObjects too: a copy, as they may be shared with other pages. */
  extended(resources: mupdf.PDFObject, xobjects: Map<string, mupdf.PDFObject>): mupdf.PDFObject {
    const copy = this.doc.newDictionary()
    if (resources.isDictionary()) resources.forEach((value, key) => copy.put(String(key), value))
    const all = this.doc.newDictionary()
    entry(resources, 'XObject')?.forEach((value, key) => all.put(String(key), value))
    for (const [key, value] of xobjects) all.put(key, value)
    copy.put('XObject', all)
    return copy
  }

  /** A tiny picture: the removal leaves pictures alone, and keeps their place in the drawing order. */
  private standIn(height: number): mupdf.PDFObject {
    const dict = this.doc.newDictionary()
    dict.put('Type', this.doc.newName('XObject'))
    dict.put('Subtype', this.doc.newName('Image'))
    dict.put('Width', 1)
    dict.put('Height', height)
    dict.put('BitsPerComponent', 8)
    dict.put('ColorSpace', this.doc.newName('DeviceGray'))
    const object = this.doc.addStream(Buffer.from([255]), dict)
    this.made.push(object.asIndirect())
    return object
  }

  private fresh(resources: mupdf.PDFObject, stem: string): string {
    const taken = entry(resources, 'XObject')
    for (;;) {
      const name = `${stem}${++this.names}`
      if (!taken || taken.get(name).isNull()) return name
    }
  }
}

function entry(resources: mupdf.PDFObject, key: string): mupdf.PDFObject | null {
  const dict = resources.isDictionary() ? resources.get(key) : null
  return dict?.isDictionary() ? dict : null
}

function numbersOf(array: mupdf.PDFObject, count: number): number[] | null {
  if (!array.isArray() || array.length !== count) return null
  const out: number[] = []
  for (let i = 0; i < count; i++) {
    const v = array.get(i)
    if (!v.isNumber()) return null
    out.push(v.asNumber())
  }
  return out
}

function textOf(stream: mupdf.PDFObject): string {
  const buffer = stream.readStream()
  try {
    return Buffer.from(buffer.asUint8Array()).toString('latin1')
  } finally {
    free(buffer)
  }
}

/** The box of four corners that make an upright rectangle; null for any other shape. */
function rectangle(points: Array<[number, number]>): Box | null {
  if (points.length < 4) return null
  const xs = points.map((p) => p[0])
  const ys = points.map((p) => p[1])
  const box: Box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.5
  const corner = ([x, y]: [number, number]): number => (near(x, box[0]) ? 0 : near(x, box[2]) ? 1 : NaN) + (near(y, box[1]) ? 0 : near(y, box[3]) ? 2 : NaN)
  const corners = points.map(corner)
  return corners.some(Number.isNaN) || new Set(corners).size < 4 ? null : box
}

/** Whether a letter stands on the line of this box. */
function startsIn(l: Letter, box: Box): boolean {
  return l.m[4] >= box[0] - 1 && l.m[4] <= box[2] + 1 && l.m[5] >= box[1] - 1 && l.m[5] <= box[3] + 1
}

function middle(box: Box): Box {
  const trim = (box[3] - box[1]) * 0.15
  return [box[0], box[1] + trim, box[2], box[3] - trim]
}

function cut(a: Box, b: Box | null): Box | null {
  return b && [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]
}

/** The displayed page: its box, and the matrix its content starts with. */
function frameOf(doc: PdfDoc, pageIndex: number): { box: Box; ctm: Matrix } {
  const page = doc.loadPage(pageIndex) as mupdf.PDFPage
  try {
    return { box: page.getBounds() as Box, ctm: page.getTransform() as Matrix }
  } finally {
    free(page)
  }
}

function walkPage(doc: PdfDoc, pageIndex: number, mode: Mode): Walk {
  const { box, ctm } = frameOf(doc, pageIndex)
  const walk = new Walk(doc, box, mode)
  const page = doc.findPage(pageIndex)
  const resources = page.getInheritable('Resources')
  // One stream: an operator and its operands may be in two of them.
  const walked = walk.stream(Buffer.from(contentOf(page)).toString('latin1'), resources, ctm, [-1e9, -1e9, 1e9, 1e9], 0)
  if (!walked.changed) return walk
  const stream = doc.addStream(Buffer.from(walked.text, 'latin1'), doc.newDictionary())
  walk.made.push(stream.asIndirect())
  page.put('Contents', stream)
  if (walked.xobjects.size > 0) page.put('Resources', walk.extended(resources, walked.xobjects))
  return walk
}

/** The result of a walk, or null for content that cannot be followed. */
function followed<T>(walk: () => T): T | null {
  try {
    return walk()
  } catch (error) {
    if (error instanceof Unreadable) return null
    throw error
  }
}

/** Keeps a page's content and resources, to put them back as they are now. */
export function keepPage(doc: PdfDoc, pageIndex: number): () => void {
  const page = doc.findPage(pageIndex)
  const kept = ['Contents', 'Resources'].map((key) => [key, page.get(key)] as const)
  return () => {
    for (const [key, value] of kept) {
      if (value.isNull()) page.delete(key)
      else page.put(key, value)
    }
  }
}

// --- what the page draws -----------------------------------------------------------------------------

/** The page's letters in the order they are drawn, and the turn of each place marked in it. */
function drawing(doc: PdfDoc, pageIndex: number): { letters: Letter[]; places: Map<number, number> } {
  const letters: Letter[] = []
  const places = new Map<number, number>()
  let turn = 0
  const add = (how: string) => (text: mupdf.Text, ctm: mupdf.Matrix): void => {
    // The font is MuPDF.js's own, shared by the letters that follow: never freed here.
    text.walk({
      showGlyph(font: mupdf.Font, trm: mupdf.Matrix, glyph: number, unicode: number, wmode: number) {
        const last = letters[letters.length - 1]
        if (glyph < 0) {
          if (last) last.key += `+${unicode}`
          return
        }
        const m = times(trm as Matrix, ctm as Matrix)
        const advance = font.advanceGlyph(glyph, wmode) || 0.5
        const xs: number[] = []
        const ys: number[] = []
        for (const [x, y] of [[0, -0.25], [advance, -0.25], [0, 0.95], [advance, 0.95]] as const) {
          xs.push(x * m[0] + y * m[2] + m[4])
          ys.push(x * m[1] + y * m[3] + m[5])
        }
        letters.push({ slanted: wmode !== 0 || isSlanted(m), hidden: how === 'hidden', key: `${how}|${font.getName()}|${glyph}|${unicode}`, m, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], at: turn++ })
      }
    })
    free(text)
  }
  const paint = (kind: string, cs: mupdf.ColorSpace | null, colour: number[], alpha: number): string => `${kind}|${cs?.getName() ?? ''}|${Array.from(colour ?? []).map((v) => v.toFixed(3)).join(',')}|${alpha.toFixed(3)}`
  const device = new mupdf.Device({
    fillText(text: mupdf.Text, ctm: mupdf.Matrix, cs: mupdf.ColorSpace, colour: number[], alpha: number) {
      add(paint('fill', cs, colour, alpha))(text, ctm)
      free(cs)
    },
    strokeText(text: mupdf.Text, stroke: mupdf.StrokeState, ctm: mupdf.Matrix, cs: mupdf.ColorSpace, colour: number[], alpha: number) {
      add(paint('stroke', cs, colour, alpha))(text, ctm)
      free(stroke, cs)
    },
    clipText(text: mupdf.Text, ctm: mupdf.Matrix) {
      add('clip')(text, ctm)
    },
    clipStrokeText(text: mupdf.Text, stroke: mupdf.StrokeState, ctm: mupdf.Matrix) {
      add('clip-stroke')(text, ctm)
      free(stroke)
    },
    ignoreText(text: mupdf.Text, ctm: mupdf.Matrix) {
      add('hidden')(text, ctm)
    },
    fillImage(image: mupdf.Image) {
      const n = image.getWidth() === 1 ? image.getHeight() - PLACE_HEIGHT : 0
      if (n > 0) places.set(n, turn++)
      free(image)
    }
  })
  const page = doc.loadPage(pageIndex) as mupdf.PDFPage
  try {
    page.runPageContents(device, mupdf.Matrix.identity)
    device.close()
  } finally {
    free(device, page)
  }
  return { letters, places }
}

/** Whether the page still draws every one of the angled `letters`: the same, in place, in the same order. */
export function slantedKept(doc: PdfDoc, pageIndex: number, letters: Letter[]): boolean {
  const now = drawing(doc, pageIndex).letters.filter((l) => l.slanted)
  return (
    now.length === letters.length &&
    now.every((l, i) => {
      const was = letters[i]!
      const size = Math.hypot(was.m[2], was.m[3]) || 1
      return l.key === was.key && l.m.every((v, k) => Math.abs(v - was.m[k]!) < (k < 4 ? size * 0.001 : 0.02))
    })
  )
}

// --- around a removal -------------------------------------------------------------------------------

/**
 * How the angled text of a page meets these groups of level lines (each a paragraph); null when none
 * comes near them, and nothing needs holding.
 */
export function aroundSlanted(doc: PdfDoc, pageIndex: number, all: Array<{ box: Box; horizontal: boolean }>, groups: Array<Array<{ box: Box }>>): Around | null {
  const angled = all.filter((l) => !l.horizontal)
  if (angled.length === 0 || !groups.some((g) => g.some((l) => angled.some((a) => meets(a.box, l.box))))) return null
  const none = groups.map(() => null)
  const plain = drawing(doc, pageIndex)
  const letters = plain.letters.filter((l) => l.slanted)
  const crossing = (from: Letter[], g: Array<{ box: Box }>): Letter[] => from.filter((l) => l.slanted && g.some((line) => meets(l.box, line.box)))
  const crossed = groups.map((g) => crossing(letters, g).length > 0)
  if (!crossed.some(Boolean)) return { crossed, places: none, stuck: crossed, letters }
  const back = keepPage(doc, pageIndex)
  let walk: Walk | null = null
  try {
    walk = walkPage(doc, pageIndex, { kind: 'hold', shift: 0, places: 'all' })
    const marked = drawing(doc, pageIndex)
    const turns = [...marked.places].flatMap(([n, at]) => (walk?.places.has(n) ? [{ n, at, depth: walk.places.get(n)!.depth }] : []))
    const stuck = groups.map(() => false)
    const places = groups.map((g, i): number | null => {
      if (!crossed[i]) return null
      let last = -1
      for (const l of marked.letters) if (!l.slanted && g.some((line) => startsIn(l, line.box))) last = l.at
      // Letters that only come near the line (its neighbour on a crooked scan) do not lie over it.
      const over = crossing(marked.letters, g.map((l) => ({ box: middle(l.box) }))).find((l) => l.at > last && !l.hidden)
      if (!over) return null
      // Outside a form rather than in it (a form can be see-through as a whole), then the last one:
      // the new words stay over everything else, as they always were.
      const best = turns.filter((t) => t.at > last && t.at < over.at).sort((a, b) => a.depth - b.depth || b.at - a.at)[0]
      if (!best) stuck[i] = true
      return best?.n ?? null
    })
    return { crossed, places, stuck, letters }
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error
    return { crossed, places: none, stuck: crossed, letters }
  } finally {
    back()
    for (const n of walk?.made ?? []) doc.deleteObject(n)
  }
}

/**
 * Runs `removal` with the page's angled text out of its reach; the places asked for are ready after it.
 * Null, with nothing done, when the page's content cannot be followed. The caller asks `slantedKept` after.
 */
export function removeAround(doc: PdfDoc, pageIndex: number, places: Set<number>, removal: () => void): Map<number, Place> | null {
  const { box } = frameOf(doc, pageIndex)
  const shift = 2 * (box[2] - box[0] + box[3] - box[1])
  const hold = followed(() => walkPage(doc, pageIndex, { kind: 'hold', shift, places }))
  if (!hold) return null
  removal()
  // Not followed: the angled text is still away, and `slantedKept` says so.
  if (!followed(() => walkPage(doc, pageIndex, { kind: 'release', shift, held: hold.held }))) return new Map()
  // Nothing is drawn there until an overlay fills it.
  for (const { object } of hold.places.values()) {
    for (const key of ['Width', 'Height', 'BitsPerComponent', 'ColorSpace']) object.delete(key)
    object.put('Subtype', doc.newName('Form'))
    object.put('BBox', [0, 0, 1, 1])
    object.writeStream(Buffer.from('', 'latin1'))
  }
  return hold.places
}
