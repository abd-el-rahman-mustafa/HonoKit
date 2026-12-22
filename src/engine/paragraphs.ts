import { detectDirection } from './bidi'
import { fromDingbats, isDingbatsFont } from './dingbats'
import { free, mupdf, rgbOf, type PdfDoc } from './mupdf'
import { repairLigatureOrder, UNMAPPED } from './text'
import { bracketsAsRead, clustersOf, joinPieces, readingOrder, splitAtGaps } from './readorder'

/**
 * Lines of text with their style, and the paragraphs they form.
 *
 * MuPDF groups lines into blocks, but on real files it over-merges (a whole column
 * with its blank lines; a 36 pt title with 12 pt body text — measured on the owner's
 * PDFs, docs/decisions.md §27). Editing a "paragraph" that mixes a heading and body
 * text would restyle both, so paragraphs are rebuilt here from MuPDF's lines: same
 * size, same weight and direction, regular spacing, overlapping columns. A blank line,
 * a jump in spacing or a change of style ends a paragraph.
 *
 * All geometry is the page as displayed: points from the top-left.
 */

export type Box = [number, number, number, number]

/** A stretch of a line in one style: what a Word run is. */
export interface StyleRun {
  text: string
  size: number
  colour: [number, number, number]
  bold: boolean
  italic: boolean
  kind: 'serif' | 'sans' | 'mono'
  /** The font's family as named in the file, without subset tag or style ("Arial", "IBMPlexSansArabic"). */
  family: string
  /** The font exactly as named in the file, subset tag included ("USSIZV+EuclidFlex"): one font object. */
  font: string
  /** Space added between letters for effect, in points (lines read with `reading`). */
  tracking?: number
  /** The web or mail address the text links to (lines read with `links`). */
  link?: string
}

export interface StyledLine {
  text: string
  /** The same text split where the style changes (logical order, spaces collapsed as in `text`). */
  runs: StyleRun[]
  box: Box
  /** Baseline y, and the x where the line starts (left for LTR, right for RTL). */
  baseline: number
  start: number
  rtl: boolean
  size: number
  colour: [number, number, number]
  bold: boolean
  italic: boolean
  kind: 'serif' | 'sans' | 'mono'
  horizontal: boolean
  /** Some letters differ from the line's main style (a bold word in a sentence). */
  mixed: boolean
  /**
   * A table-of-contents entry or a table row: dot leaders, or a tab-like jump between
   * words. Such lines are never joined into a flowing paragraph.
   */
  tabular: boolean
  /** Boxes of letters the file maps to nothing (U+FFFD): icons of an icon font, in a readable line. */
  icons?: Box[]
  /** A bullet joined to its text (joinBullets): its own runs and box, and the text's box without it. */
  marker?: { runs: StyleRun[]; box: Box; textBox: Box }
  /** The line's letters in reading order, each at its place (lines read with `glyphs`). */
  glyphs?: Glyph[]
}

export type Alignment = 'start' | 'end' | 'centre' | 'justify'

export interface Paragraph {
  lines: StyledLine[]
  text: string
  box: Box
  /** Style of the paragraph's body (the most common among its letters). */
  style: Pick<StyledLine, 'size' | 'colour' | 'bold' | 'italic' | 'kind' | 'rtl'>
  alignment: Alignment
  /** Distance between baselines; the size × 1.2 for a single line. */
  pitch: number
  /** Start edge of the first line, of the lines after it, and the far edge of the column. */
  firstStart: number
  restStart: number
  farEdge: number
  /** Letters in a different style from the body (a bold word) — lost when retyped. */
  mixedStyles: boolean
}

function toRgb(colour: number[] | undefined): [number, number, number] {
  if (!colour || colour.length === 0) return [0, 0, 0]
  if (colour.length === 1) return [colour[0]!, colour[0]!, colour[0]!]
  if (colour.length === 4) {
    const [c, m, y, k] = colour as [number, number, number, number]
    return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)]
  }
  return [colour[0]!, colour[1]!, colour[2]!]
}

export interface Glyph {
  c: string
  width: number
  box: Box
  origin: [number, number]
  family: string
  font: string
  size: number
  colour: [number, number, number]
  bold: boolean
  italic: boolean
  kind: StyledLine['kind']
  /** The web or mail address a link over this letter goes to (LineOptions.links). */
  link?: string
}

const invisible = (g: { c: string; width: number }): boolean => g.width < 0.01 && (g.c === '�' || g.c === '​')

const MARK = /\p{M}/u

/**
 * Chrome prints a letter with its marks (meem with tanween, jeem with shadda and fatha) as one
 * cluster: its letters come at zero width where the cluster starts, marks first, and the glyph
 * that draws them reads as a space at the same place with their width, or as nothing (its width
 * is then the room up to the next letter). Office drew the marks on the wrong letters, and a
 * word's first letters were split off as a line of their own. The letters take that box (the
 * letter first, its marks after it) and the false space goes (decisions §118).
 */
export function seatClusters(pieces: Array<{ glyphs: Glyph[] }>): void {
  const all = pieces.flatMap((p) => p.glyphs)
  if (!all.some((g) => g.width < 0.01 && g.c.trim() !== '' && !MARK.test(g.c))) return
  const spaces = all.filter((g) => g.c === ' ' && g.width > 0.5)
  const drawn = all.filter((g) => g.width >= 0.01)
  /**
   * The room right of `g`'s origin up to the next glyph on its line (a space too); null when a glyph
   * starts there. The cluster may begin inside the letter before it (Chrome tucks it in), or a little
   * after its end ("تُنقل": the gap read as a word space), where it then starts. With nothing after it
   * (a word's first letter at a right-to-left line's end: "أُعيد" came out "عأيد") it takes a
   * letter's usual width.
   */
  const sameLine = (g: Glyph): Glyph[] => drawn.filter((o) => Math.abs(o.origin[1] - g.origin[1]) < g.size * 0.5)
  /** The end of the glyph that stops just short of `x` on g's line (within 0.3 × size), else `x`. */
  const before = (g: Glyph, x: number): number => {
    const end = Math.max(...sameLine(g).filter((o) => o.box[2] <= x + 0.05 && o.box[2] > x - g.size * 0.3).map((o) => o.box[2]))
    return Number.isFinite(end) ? end : x
  }
  const room = (g: Glyph): Box | null => {
    const x = g.origin[0]
    const same = sameLine(g)
    if (same.some((o) => Math.abs(o.origin[0] - x) < 0.05)) return null
    const next = Math.min(...same.filter((o) => o.box[0] > x + 0.5).map((o) => o.box[0]))
    const start = Math.min(before(g, x), x)
    const end = next - x < g.size * 1.5 ? next : x + g.size * 0.3
    return [start, g.box[1], end, g.box[3]]
  }
  const used = new Set<Glyph>()
  for (const p of pieces) {
    const gs = p.glyphs
    for (let i = 0; i < gs.length; i++) {
      const g = gs[i]!
      if (g.width >= 0.01 || g.c.trim() === '') continue
      let j = i
      while (j + 1 < gs.length && gs[j + 1]!.width < 0.01 && gs[j + 1]!.c.trim() !== '' && Math.abs(gs[j + 1]!.origin[0] - g.origin[0]) < 0.05) j++
      const run = gs.slice(i, j + 1)
      // Chrome's clusters are letters with their marks. A lone letter at zero width is the end of a
      // ligature (lam-alef's alef; the yeh of "في" in a font with that ligature, where a real word
      // space starts — taken for a false space, it ate the space: "الشركةيف"), which stays with the
      // letter before it (clustersOf).
      if (run.every((x) => MARK.test(x.c)) || !run.some((x) => MARK.test(x.c))) {
        i = j
        continue
      }
      const space = spaces.find((s) => !used.has(s) && s.font === g.font && Math.abs(s.origin[0] - g.origin[0]) < 0.05 && Math.abs(s.origin[1] - g.origin[1]) < g.size * 0.5)
      // A false space can also stop a little short of the letter before it ("المسجّلة": 0.9 pt, read
      // as a word space): the cluster then starts at that letter's end, as in room().
      const box = space ? ([Math.min(space.box[0], before(g, space.box[0])), space.box[1], space.box[2], space.box[3]] as Box) : room(g)
      if (box) {
        if (space) used.add(space)
        const seated = [...run.filter((x) => !MARK.test(x.c)), ...run.filter((x) => MARK.test(x.c))]
        seated.forEach((x, k) => {
          x.box = [box[0], Math.min(x.box[1], box[1]), box[2], Math.max(x.box[3], box[3])]
          x.width = k === 0 ? box[2] - box[0] : 0
        })
        gs.splice(i, run.length, ...seated)
      }
      i = j
    }
  }
  if (used.size) for (const p of pieces) p.glyphs = p.glyphs.filter((g) => !used.has(g))
}

export interface Drawn {
  /** The letters the glyph stands for (NFKC: a lam-alef ligature is "لا"); " " for a space. */
  s: string
  font: string
  x: number
  y: number
  advance: number
  /** A Type 3 glyph MuPDF draws itself (type3Direct): the colour of its paths. */
  colour?: [number, number, number]
}

const HAIR = new mupdf.StrokeState({ lineCap: 'Butt', lineJoin: 'Miter', lineWidth: 0, miterLimit: 10 })

/**
 * Whether the page's fonts (forms one level down included) have a Type 3 font. LibreOffice writes a
 * font it cannot embed as TrueType (a variable font: Cairo) as Type 3 glyphs (d0) that take the text's colour;
 * MuPDF draws those itself, as paths, and gives their text only to be ignored: MuPDF's text has them
 * in black, and loses the letter drawn after its mark ("نادٍ" came out "نا ٍ"; decisions §137).
 */
function usesType3(doc: PdfDoc, pageIndex: number): boolean {
  const taken: Array<{ destroy(): void }> = []
  const take = <T extends { destroy(): void } | null | undefined>(o: T): T => {
    if (o) taken.push(o)
    return o
  }
  const R = (o: mupdf.PDFObject): mupdf.PDFObject => (o.isIndirect() ? take(o.resolve()) : o)
  const inFonts = (res: mupdf.PDFObject): boolean => {
    const fonts = R(take(res.get('Font')))
    let found = false
    if (fonts.isDictionary())
      fonts.forEach((f) => {
        const font = R(take(f))
        const st = font.isDictionary() ? take(font.get('Subtype')) : null
        if (st && st.isName() && st.asName() === 'Type3') found = true
      })
    return found
  }
  try {
    if (!('findPage' in doc)) return false
    const res = take(doc.findPage(pageIndex).getInheritable('Resources'))
    if (!res) return false
    const top = R(res)
    if (!top.isDictionary()) return false
    if (inFonts(top)) return true
    const xo = R(take(top.get('XObject')))
    let found = false
    if (xo.isDictionary())
      xo.forEach((x) => {
        const form = R(take(x))
        const r = form.isStream() ? R(take(form.get('Resources'))) : null
        if (r && r.isDictionary() && inFonts(r)) found = true
      })
    return found
  } catch {
    return false
  } finally {
    for (const o of taken) {
      try {
        o.destroy()
      } catch {
        /* freed */
      }
    }
  }
}

/** A glyph as drawn, with all the letters its code stands for (a cluster: "نّ", "لًا"). */
export interface Streamed {
  s: string
  font: string
  x: number
  y: number
  advance: number
  size: number
  colour: [number, number, number]
  /** A Type 3 glyph MuPDF drew itself (its text came to be ignored). */
  type3: boolean
}

/**
 * Every glyph the page draws, as a device sees it (reading lines only): MuPDF's text loses some of
 * them. `drawn`: letters drawn as text on pages where MuPDF's text has letters or marks at zero width
 * (Chrome's Arabic), and with `type3` every Type 3 glyph MuPDF draws itself, with its colour
 * (usesType3). `stream`: every glyph, as drawn, for rebuildClustered.
 */
function drawnGlyphs(page: mupdf.PDFPage | mupdf.Page, pieces: Array<{ glyphs: Glyph[] }>, type3: boolean): { drawn: Drawn[]; stream: Streamed[] } {
  const zeroWidth = pieces.some((p) => p.glyphs.some((g) => g.width < 0.01 && g.c.trim() !== ''))
  if (!zeroWidth && !type3) return { drawn: [], stream: [] }
  const drawn: Drawn[] = []
  const stream: Streamed[] = []
  // The last path filled before a glyph drawn as paths: that glyph's own, in its colour.
  let lastFill: { box: Box; colour: [number, number, number] } | null = null
  // A glyph's further letters come as glyph -1: they join the cluster of the glyph before.
  const join = (s: string): void => {
    const last = stream[stream.length - 1]
    if (last) last.s += s
  }
  const device = new mupdf.Device({
    fillPath(path: mupdf.Path, _evenOdd: boolean, ctm: mupdf.Matrix, cs: mupdf.ColorSpace, colour: number[]) {
      if (!type3) return
      try {
        lastFill = { box: path.getBounds(HAIR, ctm) as Box, colour: rgbOf(cs, Array.from(colour ?? [])) }
      } catch {
        lastFill = null
      }
      free(path, cs)
    },
    ignoreText(text: mupdf.Text, ctm: mupdf.Matrix) {
      const fill = lastFill
      lastFill = null
      if (!type3 || !fill) return free(text)
      let mine = false
      text.walk({
        showGlyph(font: mupdf.Font, trm: mupdf.Matrix, glyph: number, unicode: number, wmode: number) {
          if (unicode < 32 || unicode > 0x10ffff || (unicode >= 0xd800 && unicode <= 0xdfff) || wmode !== 0) return
          try {
            const s = String.fromCodePoint(unicode).normalize('NFKC')
            const m = mupdf.Matrix.concat(trm, ctm)
            if (glyph < 0) {
              if (!mine) return
              join(s)
              // A glyph's further letters (lam-alef's alef): as one glyph, as Chrome's "لا" is. Not a mark
              // ("تِ" is one glyph here): the letter must stay alone to be found again.
              const last = drawn[drawn.length - 1]
              if (last && last.colour && /^\p{L}$/u.test(s)) last.s += s
              return
            }
            const size = Math.hypot(m[0], m[1])
            const advance = font.advanceGlyph(glyph, 0) * size
            // Its own paths: around where it is drawn (a mark's sit beside its origin).
            mine = fill.box[2] >= m[4] - size && fill.box[0] <= m[4] + advance + size && fill.box[3] >= m[5] - size * 1.5 && fill.box[1] <= m[5] + size
            if (!mine) return
            drawn.push({ s, font: font.getName(), x: m[4], y: m[5], advance, colour: fill.colour })
            stream.push({ s, font: font.getName(), x: m[4], y: m[5], advance, size, colour: fill.colour, type3: true })
          } catch {
            /* skipped */
          }
        }
      })
      free(text)
    },
    fillText(text: mupdf.Text, ctm: mupdf.Matrix, cs: mupdf.ColorSpace, colour: number[]) {
      lastFill = null
      const rgb = rgbOf(cs, Array.from(colour ?? []))
      text.walk({
        showGlyph(font: mupdf.Font, trm: mupdf.Matrix, glyph: number, unicode: number, wmode: number) {
          // Nothing may throw back into MuPDF while it draws (its heap breaks): codes beyond Unicode are skipped.
          if (unicode < 32 || unicode > 0x10ffff || (unicode >= 0xd800 && unicode <= 0xdfff) || wmode !== 0) return
          try {
            const s = String.fromCodePoint(unicode).normalize('NFKC')
            if (glyph < 0) return join(s)
            const m = mupdf.Matrix.concat(trm, ctm)
            const size = Math.hypot(m[0], m[1])
            const advance = font.advanceGlyph(glyph, 0) * size
            stream.push({ s, font: font.getName(), x: m[4], y: m[5], advance, size, colour: rgb, type3: false })
            if (!zeroWidth || (s !== ' ' && !/^\p{L}{1,2}$/u.test(s))) return
            drawn.push({ s, font: font.getName(), x: m[4], y: m[5], advance })
          } catch {
            /* skipped */
          }
        }
      })
      free(text, cs)
    }
  })
  // Freed at once, as every device here is: left to the garbage collector, MuPDF's heap broke a few
  // newspaper pages later ("memory access out of bounds" converting the next file).
  try {
    page.run(device, mupdf.Matrix.identity)
  } catch {
    // A page that fails to draw keeps MuPDF's text as it is.
    return { drawn: [], stream: [] }
  } finally {
    try {
      device.close()
    } catch {
      /* closed */
    }
    free(device)
  }
  return { drawn, stream }
}

/**
 * Fonts whose text MuPDF reads wrong, and the page draws right (decisions §137). LibreOffice gives
 * each Arabic letter its whole cluster in the text map ("نّ", "دً", "لًا") and draws each mark as a
 * glyph of its own at zero width, mapped to rubbish ("9", "?") in a TrueType font, or to the mark in
 * a Type 3 font, whose glyph is reused with another word's cluster ("ي" read "يً" in "تأسيسه"). MuPDF's
 * text loses letters, doubles marks and moves them ("ك ّونّّ", "متكاماًالًل").
 *
 * For such a font (a Type 3 font MuPDF draws itself; or one with zero-width glyphs mapped to no mark
 * while its letters carry marks), its letters are rebuilt from the glyphs drawn: each letter glyph
 * gives its letters, and each mark drawn on it a mark: its own when it maps to one; else the mark its
 * code stands for, learnt where such a glyph sits on a letter whose map has the mark (a shadda's
 * code reads "9" everywhere, and sits on "نّ"); else its letter's marks in turn. A mark only in a
 * letter's map, with none drawn, is not there.
 */
/**
 * What the unmapped mark glyphs of each font stand for, learnt over the whole document: LibreOffice
 * writes a glyph's text map from its first use, so a letter glyph's marks are its own at its first
 * use only (the د of "واحدًا" maps to "دً", and is drawn again under a shadda in "فيعدّها"). There, the
 * unmapped glyphs drawn on it (just before it) are its marks, in turn. Read once per document.
 */
const learntByDoc = new WeakMap<object, Map<string, Map<string, string>>>()

const bracketsByDoc = new WeakMap<object, boolean>()

/**
 * How the file names brackets in right-to-left lines, from its first line that has a pair (MuPDF's
 * text, up to 100 pages): as read (true: LibreOffice and Chrome name the glyph drawn at the right of
 * "(البطاقات)" "(", though it is shaped ")"), or as drawn. A page without a pair follows it: a card's
 * lone «متحذلقة» came out reversed, as its page could not tell (readorder.ts bracketsAsRead).
 */
export function docBracketsAsRead(doc: PdfDoc): boolean {
  const cached = bracketsByDoc.get(doc)
  if (cached !== undefined) return cached
  let found: boolean | null = null
  const pages = Math.min(doc.countPages(), 100)
  for (let i = 0; i < pages && found === null; i++) {
    let page: mupdf.Page | null = null
    let stext: mupdf.StructuredText | null = null
    try {
      page = doc.loadPage(i)
      stext = page.toStructuredText('preserve-whitespace')
      let line: Array<{ c: string; x: number }> = []
      const settle = (): void => {
        if (found !== null) return
        const arabic = line.filter((g) => /\p{Script=Arabic}/u.test(g.c)).length
        const latin = line.filter((g) => /\p{Script=Latin}/u.test(g.c)).length
        const brackets = line.filter((g) => '()[]{}'.includes(g.c)).sort((a, b) => a.x - b.x)
        if (arabic > latin && brackets.some((g) => '([{'.includes(g.c)) && brackets.some((g) => ')]}'.includes(g.c))) found = ')]}'.includes(brackets[0]!.c)
      }
      stext.walk({
        beginLine() {
          line = []
        },
        onChar(c: string, origin: mupdf.Point) {
          if (c.length === 1) line.push({ c, x: origin[0] })
        },
        endLine() {
          settle()
        }
      })
    } catch {
      /* a page that fails to read tells nothing */
    } finally {
      free(stext, page)
    }
  }
  bracketsByDoc.set(doc, !!found)
  return !!found
}
export function learntMarks(doc: PdfDoc): Map<string, Map<string, string>> {
  const cached = learntByDoc.get(doc)
  if (cached) return cached
  const votes = new Map<string, Map<string, Map<string, number>>>()
  const seen = new Map<string, Set<number>>()
  const vote = (font: string, code: string, mark: string): void => {
    const f = votes.get(font) ?? new Map<string, Map<string, number>>()
    const v = f.get(code) ?? new Map<string, number>()
    v.set(mark, (v.get(mark) ?? 0) + 1)
    f.set(code, v)
    votes.set(font, f)
  }
  const pages = Math.min(doc.countPages(), 300)
  for (let i = 0; i < pages; i++) {
    let page: mupdf.Page | null = null
    // Unmapped zero-width glyphs drawn since the last letter, and the letter waiting for its cluster.
    let pending: Array<{ s: string; x: number }> = []
    let base: { font: string; s: string; x: number; advance: number; marks: Array<{ s: string; x: number }>; first: boolean } | null = null
    const settle = (): void => {
      if (!base) return
      const want = [...base.s].filter((c) => MARK.test(c))
      const on = base.marks.filter((m) => m.x >= base!.x - 2 && m.x <= base!.x + base!.advance + 2)
      if (base.first && want.length && on.length === want.length) on.forEach((m, k) => vote(base!.font, m.s, want[k]!))
      base = null
    }
    const device = new mupdf.Device({
      fillText(text: mupdf.Text, ctm: mupdf.Matrix, cs: mupdf.ColorSpace) {
        text.walk({
          showGlyph(font: mupdf.Font, trm: mupdf.Matrix, glyph: number, unicode: number, wmode: number) {
            if (unicode < 32 || unicode > 0x10ffff || (unicode >= 0xd800 && unicode <= 0xdfff) || wmode !== 0) return
            try {
              const s = String.fromCodePoint(unicode)
              if (glyph < 0) {
                if (base) base.s += s
                return
              }
              settle()
              const m = mupdf.Matrix.concat(trm, ctm)
              const size = Math.hypot(m[0], m[1])
              const advance = font.advanceGlyph(glyph, 0) * size
              const name = font.getName()
              if (advance < size * 0.01) {
                if (s.trim() && !MARK.test(s)) pending.push({ s, x: m[4] })
                return
              }
              const ids = seen.get(name) ?? new Set<number>()
              seen.set(name, ids)
              base = { font: name, s, x: m[4], advance, marks: pending, first: !ids.has(glyph) }
              ids.add(glyph)
              pending = []
            } catch {
              /* skipped */
            }
          }
        })
        settle()
        pending = []
        free(text, cs)
      }
    })
    try {
      page = doc.loadPage(i)
      page.run(device, mupdf.Matrix.identity)
    } catch {
      /* a page that fails to draw teaches nothing */
    } finally {
      try {
        device.close()
      } catch {
        /* closed */
      }
      free(device, page)
    }
  }
  const out = new Map<string, Map<string, string>>()
  for (const [font, f] of votes) {
    const m = new Map<string, string>()
    for (const [code, v] of f) m.set(code, [...v].sort((a, b) => b[1] - a[1])[0]![0])
    out.set(font, m)
  }
  learntByDoc.set(doc, out)
  return out
}

export function rebuildClustered(stream: Streamed[], pieces: Array<{ glyphs: Glyph[] }>, docMarks: () => Map<string, Map<string, string>> = () => new Map()): void {
  if (!stream.length) return
  const isMark = (c: string): boolean => MARK.test(c)
  const zero = (g: Streamed): boolean => g.advance < g.size * 0.01 && g.s.trim() !== ''
  const fonts = new Set<string>()
  const byFont = new Map<string, Streamed[]>()
  for (const g of stream) byFont.set(g.font, [...(byFont.get(g.font) ?? []), g])
  for (const [font, list] of byFont) {
    const rubbish = list.some((g) => zero(g) && ![...g.s].every(isMark))
    const clustered = list.some((g) => !zero(g) && [...g.s].some(isMark))
    if (list.some((g) => g.type3) || (rubbish && clustered)) fonts.add(font)
  }
  if (!fonts.size) return
  // Rebuilt letters, per line, from every such font: the lines are put together once at the end (a
  // line of two such fonts put together twice split its lam-alef).
  const rebuilt: Array<{ p: { glyphs: Glyph[] }; glyphs: Glyph[]; x: number }> = []
  const touched = new Set<{ glyphs: Glyph[] }>()
  for (const font of fonts) {
    const list = byFont.get(font)!.filter((g) => g.s.trim() !== '')
    const bases = list.filter((g) => !zero(g))
    // Each zero-width glyph's letter: the next letter drawn, when the mark lies over it (a mark is
    // drawn just before its letter); else the one whose advance it is drawn within (the nearest middle).
    const marksOf = new Map<Streamed, Streamed[]>()
    const over = (b: Streamed, m: Streamed): boolean => Math.abs(b.y - m.y) <= b.size && m.x >= b.x - b.size * 0.15 && m.x <= b.x + b.advance + b.size * 0.15
    list.forEach((m, i) => {
      if (!zero(m)) return
      let best: Streamed | null = null
      const next = list.slice(i + 1).find((g) => !zero(g))
      if (next && over(next, m)) best = next
      else {
        let distance = Infinity
        for (const b of bases) {
          if (!over(b, m)) continue
          const d = Math.abs(b.x + b.advance / 2 - m.x)
          if (d < distance) {
            distance = d
            best = b
          }
        }
      }
      if (best) marksOf.set(best, [...(marksOf.get(best) ?? []), m])
    })
    // What each unmapped mark glyph stands for: the marks of the letters it is drawn on, by votes.
    const votes = new Map<string, Map<string, number>>()
    for (const [b, ms] of marksOf) {
      const want = [...b.s].filter(isMark)
      const rubbish = ms.filter((m) => ![...m.s].every(isMark))
      if (!want.length || rubbish.length !== want.length) continue
      rubbish.forEach((m, i) => {
        const v = votes.get(m.s) ?? new Map<string, number>()
        v.set(want[i]!, (v.get(want[i]!) ?? 0) + 1)
        votes.set(m.s, v)
      })
    }
    const learnt = new Map<string, string>()
    for (const [code, v] of votes) learnt.set(code, [...v].sort((a, b) => b[1] - a[1])[0]![0])
    // The document's first uses decide; this page's votes only where they say nothing.
    if ([...marksOf.values()].flat().some((m) => ![...m.s].every(isMark))) for (const [code, mark] of docMarks().get(font) ?? []) learnt.set(code, mark)
    // The text's glyphs of this font: a style to copy, the line each rebuilt letter goes in.
    const old = pieces.flatMap((p) => p.glyphs.filter((g) => g.font === font).map((g) => ({ g, p })))
    if (!old.length) continue
    for (const o of old) touched.add(o.p)
    for (const b of bases) {
      // The line: the piece whose glyphs of this font lie on this baseline, nearest.
      let home: { g: Glyph; p: { glyphs: Glyph[] } } | null = null
      let distance = Infinity
      for (const o of old) {
        if (Math.abs(o.g.origin[1] - b.y) > b.size * 0.5 && Math.abs((o.g.box[1] + o.g.box[3]) / 2 - (b.y - b.size * 0.3)) > b.size * 0.5) continue
        const d = Math.max(0, o.g.box[0] - (b.x + b.advance), b.x - o.g.box[2]) + Math.abs(o.g.size - b.size)
        if (d < distance) {
          distance = d
          home = o
        }
      }
      if (!home || distance > b.size * 4) continue
      const like = home.g
      const top = b.y - (like.origin[1] - like.box[1]) * (b.size / (like.size || b.size))
      const bottom = b.y + (like.box[3] - like.origin[1]) * (b.size / (like.size || b.size))
      const glyph = (c: string, width: number): Glyph => ({ ...like, c, width, size: b.size, colour: b.colour, origin: [b.x, b.y], box: [b.x, top, b.x + width, bottom] })
      const chars = [...b.s]
      const letters = chars.filter((c) => !isMark(c))
      const ownMarks = chars.filter(isMark)
      if (!letters.length) continue
      const out: Glyph[] = []
      // As MuPDF gives a ligature: its further letters at zero width first, the glyph's width on the
      // first letter (repairLigatureOrder turns them round).
      for (const c of letters.slice(1).reverse()) out.push(glyph(c, 0))
      out.push(glyph(letters[0]!, b.advance))
      let k = 0
      for (const m of marksOf.get(b) ?? []) {
        const own = [...m.s].filter(isMark)
        const marks = own.length === [...m.s].length ? own : learnt.has(m.s) ? [learnt.get(m.s)!] : ownMarks.slice(k, k + 1)
        if (!own.length) k++
        for (const c of marks) out.push({ ...glyph(c, 0), box: [m.x, top, m.x, bottom] })
      }
      rebuilt.push({ p: home.p, glyphs: out, x: b.x + b.advance / 2 })
    }
  }
  // Spaces drawn in these fonts: kept from the text unless a rebuilt letter covers them (MuPDF made a
  // lost letter a space at its place).
  const letters = rebuilt.flatMap((r) => r.glyphs.filter((g) => g.width > 0))
  const covered = (g: Glyph): boolean => letters.some((l) => Math.min(l.box[2], g.box[2]) - Math.max(l.box[0], g.box[0]) > Math.min(g.width, l.width) * 0.4 && Math.abs(l.origin[1] - g.origin[1]) < g.size * 0.5)
  for (const p of touched) {
    const rtl = rightToLeft(p.glyphs) || rebuilt.some((r) => r.p === p && r.glyphs.some((g) => /\p{Script=Arabic}|\p{Script=Hebrew}/u.test(g.c)))
    const kept = p.glyphs.filter((g) => !fonts.has(g.font) || (g.c === ' ' && !covered(g)))
    const clusters: Array<{ glyphs: Glyph[]; x: number }> = clustersOf(kept).map((k) => ({ glyphs: k, x: (Math.min(...k.map((g) => g.box[0])) + Math.max(...k.map((g) => g.box[2]))) / 2 }))
    for (const r of rebuilt) if (r.p === p) clusters.push({ glyphs: r.glyphs, x: r.x })
    clusters.sort((a, b) => (rtl ? b.x - a.x : a.x - b.x))
    p.glyphs = clusters.flatMap((c) => c.glyphs)
  }
}

const at = (g: Glyph, d: Drawn, dx = 0.3): boolean => g.font === d.font && Math.abs(g.origin[0] - d.x) < dx && Math.abs(g.origin[1] - d.y) < g.size * 0.5

/**
 * MuPDF's text loses a letter Chrome draws just after the mark that sits on it, at the same place:
 * the shadda of "يحلّ" is drawn first, then the lam, and the text keeps the shadda only ("يح ّ").
 * A drawn letter that starts where a zero-width mark of the same font starts, with no such letter
 * near it in the text, is put back before that mark.
 */
export function restoreSwallowed(drawn: Drawn[], pieces: Array<{ glyphs: Glyph[] }>): void {
  const marks = pieces.flatMap((p) => p.glyphs.filter((g) => g.width < 0.01 && MARK.test(g.c)))
  if (marks.length === 0) return
  const all = pieces.flatMap((p) => p.glyphs)
  for (const d of drawn) {
    if (d.s.length !== 1 || d.s === ' ' || MARK.test(d.s)) continue
    const mark = marks.find((m) => at(m, d))
    if (!mark || all.some((g) => g.c === d.s && at(g, d, 1.5))) continue
    const piece = pieces.find((p) => p.glyphs.includes(mark))!
    // The mark's box is the mark's (above the letter): a letter of the same font beside it gives the height.
    const like = piece.glyphs.find((g) => g.font === mark.font && g.width >= 0.01 && !MARK.test(g.c)) ?? mark
    const letter: Glyph = { ...mark, c: d.s, width: d.advance, origin: [d.x, d.y], box: [d.x, like.box[1], d.x + d.advance, like.box[3]] }
    piece.glyphs.splice(piece.glyphs.indexOf(mark), 0, letter)
    all.push(letter)
    // MuPDF may have made the lost letter a space where it is drawn, as wide as it (a Type 3
    // heading's "نادٍ" read "نا ٍ"): that space goes.
    const space = piece.glyphs.find((g) => g.c === ' ' && Math.abs(g.origin[0] - d.x) < 0.5 && Math.abs(g.origin[1] - d.y) < g.size * 0.5 && Math.abs(g.width - d.advance) < Math.max(0.5, d.advance * 0.15))
    if (space) {
      piece.glyphs.splice(piece.glyphs.indexOf(space), 1)
      all.splice(all.indexOf(space), 1)
    }
  }
}

/** Whether a piece runs right to left (its letters' origins fall from one to the next). */
function rightToLeft(glyphs: Glyph[]): boolean {
  let rtl = 0
  let ltr = 0
  const letters = glyphs.filter((g) => g.width >= 0.01)
  for (let i = 0; i + 1 < letters.length; i++) {
    if (letters[i + 1]!.origin[0] < letters[i]!.origin[0]) rtl++
    else ltr++
  }
  return rtl > ltr
}


/** Arabic letters that differ only by their dots share a shape (ج خ → ح, ذ → د, ش → س …). */
const SKELETON: Record<string, string> = { ج: 'ح', خ: 'ح', ذ: 'د', ز: 'ر', ش: 'س', ض: 'ص', ظ: 'ط', غ: 'ع', ق: 'ف', ت: 'ب', ث: 'ب', ن: 'ب', ي: 'ب', ى: 'ب', ئ: 'ب', ة: 'ه', أ: 'ا', إ: 'ا', آ: 'ا' }
const skeleton = (c: string): string => SKELETON[c] ?? c

/** MuPDF's lam-alef: the alef at zero width just before the lam that carries the glyph's width. */
function ligatureAlef(g: Glyph, pieces: Array<{ glyphs: Glyph[] }>): boolean {
  if (g.c !== 'ا' || g.width >= 0.01) return false
  const p = pieces.find((x) => x.glyphs.includes(g))
  const next = p?.glyphs[p.glyphs.indexOf(g) + 1]
  return !!next && next.c === 'ل' && next.width >= 0.01
}

/**
 * After clusters are seated (seatClusters), two more of MuPDF's losses on Chrome's Arabic, read
 * against what is drawn ("الحالات" came out "الح لات"):
 * - a letter drawn with its own width where the text has only a space MuPDF made up (nothing is
 *   drawn there, and no letter of the text has width there): the space is that letter;
 * - a lam-alef ligature whose text kept only the lam: its alef is put before it at zero width, as
 *   MuPDF gives a ligature (repairLigatureOrder turns it round).
 */
export function restoreDrawn(drawn: Drawn[], pieces: Array<{ glyphs: Glyph[] }>): void {
  if (drawn.length === 0) return
  const spaces = drawn.filter((d) => d.s === ' ')
  const all = pieces.flatMap((p) => p.glyphs)
  const madeUp = all.filter((g) => g.c === ' ' && g.width >= 0.5 && !spaces.some((d) => Math.abs(d.x - g.origin[0]) < 0.3 && Math.abs(d.y - g.origin[1]) < g.size * 0.5))
  for (const d of drawn) {
    if (d.s === ' ') continue
    if (d.s.length === 1) {
      if (d.advance < 0.5 || MARK.test(d.s)) continue
      if (all.some((g) => at(g, d) && g.width >= 0.01 && g.c.trim() !== '')) continue
      // The text may already have this glyph as a letter of the same shape with its dots (a
      // letter-spaced heading: ج drawn as a dotless ح glyph, the ج at zero width beside it, a little
      // lower): then nothing is lost. A lam-alef's own alef at zero width does not count.
      const shape = skeleton(d.s)
      if (all.some((g) => skeleton(g.c) === shape && !ligatureAlef(g, pieces) && Math.abs(g.origin[0] - d.x) < d.advance + 4 && Math.abs(g.origin[1] - d.y) < g.size)) continue
      const space = madeUp.find((g) => Math.abs(g.origin[0] - d.x) < 0.3 && Math.abs(g.origin[1] - d.y) < g.size * 0.5)
      if (!space) continue
      madeUp.splice(madeUp.indexOf(space), 1)
      space.c = d.s
      space.font = d.font
      const like = all.find((g) => g.font === d.font && g.width >= 0.01 && g.c.trim() !== '' && !MARK.test(g.c))
      if (like) Object.assign(space, { family: like.family, size: like.size, colour: like.colour, bold: like.bold, italic: like.italic, kind: like.kind })
      space.width = d.advance
      space.box = [d.x, like?.box[1] ?? space.box[1], d.x + d.advance, like?.box[3] ?? space.box[3]]
    } else {
      const [first, second] = [...d.s]
      const lead = all.find((g) => g.c === first && at(g, d))
      if (!lead || all.some((g) => g.c === second && g.font === d.font && Math.abs(g.origin[1] - d.y) < g.size * 0.5 && Math.abs(g.origin[0] - d.x) <= d.advance + 0.5)) continue
      const piece = pieces.find((p) => p.glyphs.includes(lead))!
      const tail: Glyph = { ...lead, c: second!, width: 0, box: [lead.box[0], lead.box[1], lead.box[0], lead.box[3]] }
      piece.glyphs.splice(piece.glyphs.indexOf(lead), 0, tail)
      all.push(tail)
    }
  }
}

function mostCommon<T>(values: T[], key: (v: T) => string): T {
  const counts = new Map<string, { n: number; v: T }>()
  for (const v of values) {
    const k = key(v)
    const e = counts.get(k)
    if (e) e.n++
    else counts.set(k, { n: 1, v })
  }
  return [...counts.values()].sort((a, b) => b.n - a.n)[0]!.v
}

export interface LineOptions {
  /** Each line with its letters and their places: a spreadsheet cuts lines into cells (office/xlsx.ts). */
  glyphs?: boolean
  /**
   * Letters in reading order from their places on the page (readorder.ts): pieces of one line
   * joined, mixed Arabic and Latin text in logical order, letter-spaced words without the spaces
   * MuPDF put between their letters, symbol bullets as bullets. For conversion to Office; the
   * editor keeps MuPDF's own order, which its glyph positions follow.
   */
  reading?: boolean
  /** Each letter under a link to a web or mail address takes that address (StyleRun.link). */
  links?: boolean
}

/** How far a letter's box leans right (its top's shift over its height): 0 upright, 0.2–0.3 italic. */
function leanOf(q: mupdf.Quad): number {
  const height = q[5] - q[1]
  return height > 0.1 ? (q[0] - q[4]) / height : 0
}

/** Addresses a converted document may link to: the web and mail, never a file or a script. */
const LINKABLE = /^(https?:\/\/|mailto:|ftp:\/\/)/i

/** The page's links to web and mail addresses, with their boxes. */
function addressLinks(page: mupdf.Page): Array<{ box: Box; uri: string }> {
  let links: mupdf.Link[] = []
  try {
    links = page.getLinks()
    const out: Array<{ box: Box; uri: string }> = []
    for (const link of links) {
      const b = link.getBounds()
      let uri = ''
      try {
        uri = link.getURI() ?? ''
      } catch {
        continue
      }
      if (b[2] > b[0] && b[3] > b[1] && LINKABLE.test(uri.trim())) out.push({ box: [b[0], b[1], b[2], b[3]], uri: uri.trim() })
    }
    return out
  } catch {
    return []
  } finally {
    free(...links)
  }
}

/** Gives each letter the address of the link its middle lies in. */
function markLinks(glyphs: Glyph[], links: Array<{ box: Box; uri: string }>): void {
  if (links.length === 0) return
  for (const g of glyphs) {
    const x = (g.box[0] + g.box[2]) / 2
    const y = (g.box[1] + g.box[3]) / 2
    const hit = links.find((l) => x >= l.box[0] - 0.5 && x <= l.box[2] + 0.5 && y >= l.box[1] - 0.5 && y <= l.box[3] + 0.5)
    if (hit) g.link = hit.uri
  }
}

/** Every line of text on a page, with its style. Lines that are only spaces are left out. */
export function styledLines(doc: PdfDoc, pageIndex: number, options: LineOptions = {}): StyledLine[] {
  const page = doc.loadPage(pageIndex)
  const stext = page.toStructuredText('preserve-whitespace')
  const out: StyledLine[] = []
  const pieces: Array<{ glyphs: Glyph[]; horizontal: boolean }> = []
  let glyphs: Glyph[] = []
  let horizontal = true
  try {
    stext.walk({
      beginLine(_bbox: mupdf.Rect, _wmode: number, dir: mupdf.Point) {
        glyphs = []
        horizontal = Math.abs(dir[1]) < 0.01
      },
      onChar(c: string, origin: mupdf.Point, font: mupdf.Font, size: number, quad: mupdf.Quad, colour: mupdf.Color) {
        const xs = [quad[0], quad[2], quad[4], quad[6]]
        const ys = [quad[1], quad[3], quad[5], quad[7]]
        const name = font.getName()
        glyphs.push({
          // Reading: a Zapf Dingbats letter is the symbol it draws (dingbats.ts).
          c: options.reading && isDingbatsFont(name) ? fromDingbats(c) : c,
          width: Math.max(...xs) - Math.min(...xs),
          box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
          origin: [origin[0], origin[1]],
          family: familyOf(name),
          font: name,
          size,
          colour: toRgb(Array.from(colour ?? [])),
          bold: font.isBold() || /bold|black|heavy|semibold/i.test(name),
          // Reading: letters slanted by the text matrix are italic too (a fake italic, as Chrome
          // draws a web font with no italic face: an upright font leaning 0.27 in pdf.pdf).
          italic: font.isItalic() || /italic|oblique/i.test(name) || (!!options.reading && horizontal && leanOf(quad) > 0.1),
          // The name wins over the font's own flags, which files often get wrong (Work Sans flagged serif).
          kind: kindOf(name, font)
        })
      },
      endLine() {
        pieces.push({ glyphs: glyphs.filter((g) => !invisible(g)), horizontal })
      }
    })
    const type3 = !!options.reading && usesType3(doc, pageIndex)
    const { drawn, stream } = options.reading ? drawnGlyphs(page, pieces, type3) : { drawn: [], stream: [] }
    if (options.reading) restoreSwallowed(drawn, pieces)
    // The page's lines are all read before clusters are seated: a cluster's glyph is in another line.
    if (options.reading) seatClusters(pieces)
    if (options.reading) restoreDrawn(drawn, pieces)
    // After Chrome's repairs, which would take a rebuilt lam-alef's zero-width alef for a cluster's.
    if (options.reading) rebuildClustered(stream, pieces, () => learntMarks(doc))
    for (const p of pieces) repairLigatureOrder(p.glyphs)
    if (options.reading) weighType3(page, pieces.flatMap((p) => p.glyphs))
    if (options.links) markLinks(pieces.flatMap((p) => p.glyphs), addressLinks(page))
  } finally {
    free(stext, page)
  }
  const withGlyphs = (line: StyledLine | null, own: Glyph[]): StyledLine | null => (line && options.glyphs ? { ...line, glyphs: own } : line)
  if (options.reading) {
    const across = joinPieces(pieces.filter((p) => p.horizontal).map((p) => p.glyphs))
    const lines = across.flatMap(splitAtGaps)
    // How the page names its brackets, from its lines with a pair: a line with a lone « follows them.
    const votes = lines.map((line) => bracketsAsRead(clustersOf(line)))
    const pageAsRead = votes.includes(false) ? false : votes.includes(true) || docBracketsAsRead(doc)
    for (const line of lines) {
      // Clusters are taken per MuPDF piece order inside the joined line, which keeps marks with their letters.
      const ordered = readingOrder(clustersOf(line), pageAsRead)
      const built = withGlyphs(lineOf(ordered.glyphs, true, ordered.rtl), ordered.glyphs)
      if (built) out.push(ordered.tracking > 0 ? { ...built, runs: built.runs.map((r) => ({ ...r, tracking: ordered.tracking })) } : built)
    }
    for (const p of pieces.filter((p) => !p.horizontal)) {
      const built = withGlyphs(lineOf(p.glyphs, false), p.glyphs)
      if (built) out.push(built)
    }
  } else {
    for (const p of pieces) {
      const built = withGlyphs(lineOf(p.glyphs, p.horizontal), p.glyphs)
      if (built) out.push(built)
    }
  }
  return joinBullets(withoutOverprints(out.map(realSymbols)))
}

/**
 * Type 3 fonts (how Chrome prints some web fonts) have no weight in their names ("Type3 (6 0 R)"),
 * so a runbook's bold title and headings came out regular. Their weight is read from the ink: on
 * the page as drawn, the share of each letter's box its strokes darken (against the box's own
 * background and the letter's colour). Measured on real files, bold letters lay down 1.6 to 2
 * times the ink of the page's main font, semibold about 1.4 times, italic the same.
 */
function weighType3(page: mupdf.Page, glyphs: Glyph[]): void {
  const lum = (g: Glyph): number => 0.3 * g.colour[0] + 0.59 * g.colour[1] + 0.11 * g.colour[2]
  const type3 = glyphs.filter((g) => g.font.startsWith('Type3') && g.c.trim() !== '' && !g.bold && lum(g) < 0.6)
  if (type3.length < 20) return
  const scale = 2
  let pixmap: mupdf.Pixmap | null = null
  const fonts = new Map<string, { ink: number; n: number }>()
  try {
    pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceGray, false)
    const px = pixmap.getPixels()
    const w = pixmap.getWidth()
    const h = pixmap.getHeight()
    for (const g of type3) {
      const x0 = Math.max(0, Math.floor(g.box[0] * scale))
      const x1 = Math.min(w, Math.ceil(g.box[2] * scale))
      const y0 = Math.max(0, Math.floor(g.box[1] * scale))
      const y1 = Math.min(h, Math.ceil(g.box[3] * scale))
      if (x1 - x0 < 2 || y1 - y0 < 2) continue
      let background = 0
      let sum = 0
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) {
          const v = px[y * w + x]!
          if (v > background) background = v
          sum += v
        }
      const area = (x1 - x0) * (y1 - y0)
      const contrast = background - lum(g) * 255
      if (contrast < 60) continue
      const e = fonts.get(g.font) ?? { ink: 0, n: 0 }
      e.ink += (background * area - sum) / area / contrast
      e.n++
      fonts.set(g.font, e)
    }
  } catch {
    return
  } finally {
    free(pixmap)
  }
  // The font with the most letters is the body text, taken as regular.
  const body = [...fonts.values()].sort((a, b) => b.n - a.n)[0]
  if (!body || body.n < 40) return
  const heavy = new Set([...fonts].filter(([, e]) => e.n >= 3 && e.ink / e.n >= (body.ink / body.n) * 1.35).map(([name]) => name))
  for (const g of glyphs) if (heavy.has(g.font)) g.bold = true
}

/** One line from its glyphs in text order; null for a line of spaces. `rtl` overrides the direction found from the text. */
function lineOf(kept: Glyph[], horizontal: boolean, rtlGiven?: boolean): StyledLine | null {
  const printed = kept.filter((g) => g.c.trim() !== '')
  if (printed.length === 0) return null
  const text = kept.map((g) => g.c).join('').replace(/\s+/g, ' ').trim()
  // Symbol-font bullets and the like are part of the line but not its style.
  const letters = printed.filter((g) => /\p{L}|\p{N}/u.test(g.c))
  const body = letters.length ? letters : printed
  const style = mostCommon(body, (g) => `${Math.round(g.size * 2)}|${g.bold}|${g.italic}|${g.kind}|${g.colour.map((v) => v.toFixed(2)).join(',')}`)
  const rtl = rtlGiven ?? detectDirection(text) === 'rtl'
  const apart = bulletApart(kept, printed, rtl, style.size)
  // A jump between neighbouring glyphs much wider than a space: a tab stop or a table column.
  // Justified text spreads *every* word gap alike, so only a gap far wider than the line's
  // other word gaps counts (a narrow justified column is not a table). A bullet's tab is neither.
  const byX = [...kept].filter((g) => g.c.trim() !== '' && g !== apart?.bullet).sort((a, b) => a.box[0] - b.box[0])
  const gaps: number[] = []
  for (let i = 1; i < byX.length; i++) {
    const gap = byX[i]!.box[0] - byX[i - 1]!.box[2]
    if (gap > style.size * 0.15) gaps.push(gap)
  }
  gaps.sort((a, b) => a - b)
  const widestGap = gaps[gaps.length - 1] ?? 0
  const typicalGap = gaps.length > 1 ? gaps[Math.floor((gaps.length - 1) / 2)]! : 0
  const tabStop = widestGap > style.size * 1.6 && (gaps.length < 2 || widestGap > typicalGap * 2.5)
  const tabular = /(\.\s?){4,}|…{2,}|_{4,}|(·\s?){3,}/.test(text) || tabStop
  // Lone letters the file maps to nothing (icons: an envelope before an address) are drawn apart
  // (office/build.ts): the line's box is its text's. A line mostly of them keeps its whole box (§68).
  // Only those lone ones leave the box: runs of unmapped letters are text the line is read from (§138),
  // and an Arabic line with "و" alone between two numbers lost both its ends.
  const lone = printed.filter((g, i) => g.c === UNMAPPED && printed[i - 1]?.c !== UNMAPPED && printed[i + 1]?.c !== UNMAPPED)
  const icons = lone.map((g) => g.box)
  const inked = icons.length && icons.length * 3 <= printed.length ? printed.filter((g) => !lone.includes(g)) : printed
  const box: Box = [Math.min(...inked.map((g) => g.box[0])), Math.min(...inked.map((g) => g.box[1])), Math.max(...inked.map((g) => g.box[2])), Math.max(...inked.map((g) => g.box[3]))]
  return {
    ...(icons.length ? { icons } : {}),
    ...(apart ? { marker: apart.marker } : {}),
    text,
    runs: apart ? apart.runs : runsOf(kept),
    box,
    baseline: style.origin[1],
    start: rtl ? box[2] : box[0],
    rtl,
    size: style.size,
    colour: style.colour,
    bold: style.bold,
    italic: style.italic,
    kind: style.kind,
    horizontal,
    mixed: body.some((g) => g.bold !== style.bold || g.italic !== style.italic || Math.abs(g.size - style.size) > 0.6),
    tabular
  }
}

const BULLET = /^[•▪◦‣●○■□·❑❖➢➤➔✓]$/u

/**
 * A bullet set apart from its text by more than a space (a tab in the source): the line's marker,
 * as joinBullets makes one of a bullet drawn on its own, so the text starts where it was printed.
 * MuPDF read a guide's "•" and its text as one line, and Office put the text a space after the
 * bullet, 8 pt before its place and before its own wrapped lines.
 */
function bulletApart(kept: Glyph[], printed: Glyph[], rtl: boolean, size: number): { bullet: Glyph; marker: NonNullable<StyledLine['marker']>; runs: StyleRun[] } | null {
  const [bullet, next] = printed
  if (!bullet || !next || !BULLET.test(bullet.c)) return null
  const gap = rtl ? bullet.box[0] - next.box[2] : next.box[0] - bullet.box[2]
  if (gap < size * 0.6 || gap > size * 4) return null
  const rest = kept.slice(kept.indexOf(next))
  const inked = rest.filter((g) => g.c.trim() !== '')
  const textBox: Box = [Math.min(...inked.map((g) => g.box[0])), Math.min(...inked.map((g) => g.box[1])), Math.max(...inked.map((g) => g.box[2])), Math.max(...inked.map((g) => g.box[3]))]
  const markerRuns = runsOf([bullet])
  return {
    bullet,
    marker: { runs: markerRuns, box: [...bullet.box], textBox },
    runs: [...markerRuns.map((r) => ({ ...r, text: `${r.text} ` })), ...runsOf(rest)]
  }
}

/** "ABCDEF+Arial-BoldMT", "IBMPlexSansArabic-Regular-9538" → "Arial", "IBMPlexSansArabic". */
export function familyOf(name: string): string {
  return name
    .replace(/^[A-Z]{6}\+/, '')
    .replace(/-\d+$/, '')
    .replace(/[-,](Bold|Italic|Oblique|Regular|Roman|Medium|Light|Semibold|SemiBold|Black|Heavy|Book|MT|PS|BoldMT|ItalicMT|BoldItalicMT|BoldItalic|PSMT|Thin|ExtraLight|ExtraBold)+$/i, '')
    .replace(/(MT|PSMT)$/, '')
}

/** The line's glyphs as style runs, spaces collapsed and ends trimmed as the line's text is. */
function runsOf(glyphs: Glyph[]): StyleRun[] {
  const runs: StyleRun[] = []
  let pendingSpace = false
  for (const g of glyphs) {
    if (/\s/.test(g.c)) {
      pendingSpace = runs.length > 0
      continue
    }
    const last = runs[runs.length - 1]
    const same = last && last.bold === g.bold && last.italic === g.italic && Math.abs(last.size - g.size) < 0.6 && last.kind === g.kind && last.font === g.font && last.colour.every((v, i) => Math.abs(v - g.colour[i]!) < 0.02) && last.link === g.link
    if (same) last.text += (pendingSpace ? ' ' : '') + g.c
    else {
      // The space after a link stays out of it.
      const spaceAfterLink = pendingSpace && !!last?.link
      if (pendingSpace && last && !spaceAfterLink) last.text += ' '
      runs.push({ text: (spaceAfterLink ? ' ' : '') + g.c, size: g.size, colour: g.colour, bold: g.bold, italic: g.italic, kind: g.kind, family: g.family, font: g.font, ...(g.link ? { link: g.link } : {}) })
    }
    pendingSpace = false
  }
  return runs
}

const MARKER_ONLY = /^([•▪◦‣●○■□·\-–*❑❖➢➔✓]|\d{1,3}[.)])$/u

/**
 * A bullet drawn as its own piece of text comes back from MuPDF as a line of its own.
 * Joined to the text beside it (same baseline, a little to its right), so the bullet
 * and its words form one line and the paragraph keeps its hanging indent.
 */
function joinBullets(lines: StyledLine[]): StyledLine[] {
  const gone = new Set<StyledLine>()
  for (const marker of lines) {
    if (!MARKER_ONLY.test(marker.text)) continue
    const text = lines.find(
      (l) =>
        l !== marker &&
        !gone.has(l) &&
        Math.abs(l.baseline - marker.baseline) < marker.size * 0.3 &&
        (marker.rtl ? marker.box[0] - l.box[2] : l.box[0] - marker.box[2]) > 0 &&
        (marker.rtl ? marker.box[0] - l.box[2] : l.box[0] - marker.box[2]) < marker.size * 3
    )
    if (!text) continue
    gone.add(marker)
    text.marker = { runs: marker.runs.map((r) => ({ ...r })), box: [...marker.box], textBox: [...text.box] }
    if (marker.glyphs?.length && text.glyphs) {
      const last = marker.glyphs[marker.glyphs.length - 1]!
      text.glyphs = [...marker.glyphs, { ...last, c: ' ', width: 0 }, ...text.glyphs]
    }
    text.text = `${marker.text} ${text.text}`
    text.runs = [...marker.runs.map((r) => ({ ...r, text: `${r.text} ` })), ...text.runs]
    text.box = [Math.min(marker.box[0], text.box[0]), Math.min(marker.box[1], text.box[1]), Math.max(marker.box[2], text.box[2]), Math.max(marker.box[3], text.box[3])]
    text.start = text.rtl ? text.box[2] : text.box[0]
  }
  return lines.filter((l) => !gone.has(l))
}

const sameStyle = (a: StyledLine, b: StyledLine): boolean => Math.abs(a.size - b.size) < 0.6 && a.bold === b.bold && a.rtl === b.rtl && a.kind === b.kind

/**
 * Groups a page's lines into paragraphs, top to bottom. `loose`: a full line whose words are
 * partly bold continues its paragraph even when bold wins the line (Office conversion; the
 * editor restyles a paragraph as one, so it keeps them apart).
 */
const ITEM_BULLET = /^[•▪◦‣●○■□·➢➤✓❑❖➔]\s/u
const startsItem = (l: StyledLine): boolean => !!l.marker || ITEM_BULLET.test(l.text)

export function paragraphs(lines: StyledLine[], loose = false): Paragraph[] {
  const sorted = [...lines].filter((l) => l.horizontal).sort((a, b) => a.baseline - b.baseline || a.box[0] - b.box[0])
  const groups: StyledLine[][] = []
  for (const line of sorted) {
    // Loose (conversion): a line that starts with a bullet starts a list item, never continues the
    // line above — a CV's first bullet line joined its job title, and its own lines fell apart.
    if (loose && startsItem(line)) {
      groups.push([line])
      continue
    }
    let joined = false
    // The most recent group this line can continue: directly below its last line. Any group, not
    // only the last few: a magazine page's cover captions and its other columns started five groups
    // on the rows between two lines of one letter, which then lost its last word ("slowly!").
    for (let g = groups.length - 1; g >= 0; g--) {
      const group = groups[g]!
      const last = group[group.length - 1]!
      const gap = line.baseline - last.baseline
      const pitch = group.length > 1 ? group[group.length - 1]!.baseline - group[group.length - 2]!.baseline : null
      if (gap > Math.max(last.size * 1.75, (pitch ?? 0) + last.size * 0.25)) continue
      const overlap = Math.min(line.box[2], last.box[2]) - Math.max(line.box[0], last.box[0])
      if (overlap <= 0) continue
      const regular = pitch === null ? gap > last.size * 0.9 && gap < last.size * 1.75 : Math.abs(gap - pitch) < last.size * 0.25
      // A line well short of the column ended its paragraph (the usual last line).
      const column = Math.max(...group.map((l) => l.box[2] - l.box[0]), line.box[2] - line.box[0])
      const lastWasFull = last.box[2] - last.box[0] >= column * 0.6
      const joinable = !line.tabular && !last.tabular && lastWasFull
      const styled = sameStyle(line, last) || (loose && (line.mixed || last.mixed) && Math.abs(line.size - last.size) < 0.6 && line.rtl === last.rtl && line.kind === last.kind)
      if (joinable && styled && regular && overlap > Math.min(line.box[2] - line.box[0], last.box[2] - last.box[0]) * 0.3) {
        group.push(line)
        joined = true
        break
      }
    }
    if (!joined) groups.push([line])
  }
  return groups.map(describe)
}

function describe(lines: StyledLine[]): Paragraph {
  const first = lines[0]!
  const rtl = mostCommon(lines, (l) => String(l.rtl)).rtl
  const body = mostCommon(lines, (l) => `${Math.round(l.size * 2)}|${l.bold}|${l.italic}|${l.kind}`)
  const box: Box = [Math.min(...lines.map((l) => l.box[0])), Math.min(...lines.map((l) => l.box[1])), Math.max(...lines.map((l) => l.box[2])), Math.max(...lines.map((l) => l.box[3]))]
  const pitches = lines.slice(1).map((l, i) => l.baseline - lines[i]!.baseline)
  const pitch = pitches.length ? pitches.sort((a, b) => a - b)[Math.floor(pitches.length / 2)]! : first.size * 1.2
  // Which edges line up decides the alignment; the last line of a paragraph is usually short.
  const starts = lines.map((l) => (rtl ? l.box[2] : l.box[0]))
  const ends = lines.map((l) => (rtl ? l.box[0] : l.box[2]))
  const tol = Math.max(2, first.size * 0.35)
  const bodyStarts = starts.slice(1)
  const startsAlign = bodyStarts.length === 0 || bodyStarts.every((s) => Math.abs(s - bodyStarts[0]!) < tol)
  const fullLines = ends.slice(0, -1)
  const endsAlign = fullLines.length > 0 && fullLines.every((e) => Math.abs(e - fullLines[0]!) < tol)
  const centres = lines.map((l) => (l.box[0] + l.box[2]) / 2)
  const centred = lines.length > 1 && centres.every((c) => Math.abs(c - centres[0]!) < tol) && !startsAlign
  // Every line ending at the same edge while the last starts elsewhere: the lines hang from their end
  // edge. Arabic printed left to right (a list item in a page set left to right) has its short last
  // line on the right; taken as right-aligned, a wider substitute font pushed the words over the bullet.
  const allEndsAlign = ends.every((e) => Math.abs(e - ends[0]!) < tol)
  // The last line well inside the first (more than a hanging indent): not an indented first line.
  const inward = (starts[starts.length - 1]! - starts[0]!) * (rtl ? -1 : 1)
  const hangsFromEnd = lines.length > 1 && allEndsAlign && inward >= Math.max(tol, first.size * 3)
  let alignment: Alignment = 'start'
  if (centred) alignment = 'centre'
  else if (lines.length > 1 && startsAlign && endsAlign && lines.length > 2) alignment = 'justify'
  else if (lines.length > 1 && !startsAlign && endsAlign) alignment = 'end'
  else if (hangsFromEnd) alignment = 'end'
  const farEdge = rtl ? Math.min(...lines.map((l) => l.box[0])) : Math.max(...lines.map((l) => l.box[2]))
  return {
    lines,
    text: lines.map((l) => l.text).join(' '),
    box,
    style: { size: body.size, colour: body.colour, bold: body.bold, italic: body.italic, kind: body.kind, rtl },
    alignment,
    pitch,
    firstStart: starts[0]!,
    restStart: lines.length > 1 ? starts[1]! : starts[0]!,
    farEdge,
    mixedStyles: lines.some((l) => l.mixed || !sameStyle(l, body))
  }
}

/** The paragraph at a point or box on the page, or null. */
export function paragraphAt(doc: PdfDoc, pageIndex: number, box: Box): Paragraph | null {
  const all = paragraphs(styledLines(doc, pageIndex))
  const cx = (box[0] + box[2]) / 2
  const cy = (box[1] + box[3]) / 2
  // The interface sends the exact box of the paragraph's first line: that paragraph, even where
  // others overlap it (a caption on a photo, a date line on a banner). Taking the first paragraph
  // around the point edited a neighbour instead — retyping a caption unchanged rewrote another.
  const same = (a: Box): boolean => a.every((v, i) => Math.abs(v - box[i]!) < 0.6)
  const exact = all.find((p) => same(p.lines[0]!.box)) ?? all.find((p) => p.lines.some((l) => same(l.box)))
  if (exact) return exact
  const inside = all.filter((p) => p.lines.some((l) => cx >= l.box[0] - 1 && cx <= l.box[2] + 1 && cy >= l.box[1] - 1 && cy <= l.box[3] + 1))
  // Several around the point: the one whose line is closest in size to the box given.
  const fit = (p: Paragraph): number => Math.min(...p.lines.map((l) => l.box.reduce((n, v, i) => n + Math.abs(v - box[i]!), 0)))
  if (inside.length) return inside.sort((a, b) => fit(a) - fit(b))[0]!
  // Otherwise the paragraph with the most overlap.
  const area = (p: Paragraph): number =>
    Math.max(0, Math.min(p.box[2], box[2]) - Math.max(p.box[0], box[0])) * Math.max(0, Math.min(p.box[3], box[3]) - Math.max(p.box[1], box[1]))
  const best = all.map((p) => ({ p, a: area(p) })).sort((a, b) => b.a - a.a)[0]
  return best && best.a > 0 ? best.p : null
}

/**
 * Serif, sans or mono, by the font's name first: an embedded font's own serif flag is often
 * wrong (Futura and Euclid came out serif, and were retyped in a Times look).
 */
export function kindOf(name: string, font?: { isMono(): boolean; isSerif(): boolean }): 'serif' | 'sans' | 'mono' {
  if (/courier|mono|consol/i.test(name) || font?.isMono()) return 'mono'
  if (/sans|arial|helvetica|verdana|tahoma|calibri|segoe|futura|myriad|euclid|avenir|gill|frutiger|univers|optima|franklin|\bdin|gotham|montserrat|roboto|\blato|proxima|grotesk|grotesque|trebuchet|century ?gothic|candara|corbel|aptos|\binter\b|kufi/i.test(name)) return 'sans'
  if (/times|serif|roman|georgia|garamond|century|bookman|book ?antiqua|palatino|minion|cambria|baskerville|caslon|bodoni|didot|pensum|naskh/i.test(name)) return 'serif'
  return font?.isSerif() ? 'serif' : 'sans'
}

/**
 * Drops lines drawn a second time on top of another: Arabic newspapers exported from InDesign
 * draw the end of each justified line again ("خويـــة" over "...الأخويـــة"). Read as their own
 * lines, those copies were glued into paragraphs ("البلدين، شاور") and edits wrote them twice.
 * A copy lies inside the other line's box, on its baseline, with no letters the other lacks.
 */
export function withoutOverprints<L extends { text: string; box: Box; baseline: number; size: number }>(lines: L[]): L[] {
  const letters = (t: string): Map<string, number> => {
    const m = new Map<string, number>()
    for (const c of t.replace(/[\sـ]/g, '')) m.set(c, (m.get(c) ?? 0) + 1)
    return m
  }
  const counts = lines.map((l) => letters(l.text))
  const total = (m: Map<string, number>): number => [...m.values()].reduce((a, b) => a + b, 0)
  const dropped = new Set<number>()
  lines.forEach((a, i) => {
    const mine = counts[i]!
    const size = total(mine)
    if (size === 0) return
    for (let j = 0; j < lines.length; j++) {
      if (j === i || dropped.has(j)) continue
      const b = lines[j]!
      const theirs = counts[j]!
      const bigger = total(theirs) > size || (total(theirs) === size && j < i)
      if (!bigger) continue
      if (Math.abs(a.baseline - b.baseline) > Math.max(0.6, a.size * 0.08) || Math.abs(a.size - b.size) > 0.6) continue
      if (a.box[0] < b.box[0] - 1.5 || a.box[2] > b.box[2] + 1.5) continue
      if ([...mine].every(([c, n]) => (theirs.get(c) ?? 0) >= n)) {
        dropped.add(i)
        return
      }
    }
  })
  return dropped.size ? lines.filter((_, i) => !dropped.has(i)) : lines
}

/**
 * The Symbol font's private-use codes for ® © ™ (Adobe's U+F8E8–F8EA sans and U+F6D9–F6DB serif
 * forms), read as the real characters: retyped as private codes no font has, "Adobe® Reader" lost
 * its ® (decisions §58).
 */
const SYMBOLS: Record<string, string> = { '\uF8E8': '\u00AE', '\uF8E9': '\u00A9', '\uF8EA': '\u2122', '\uF6DA': '\u00AE', '\uF6D9': '\u00A9', '\uF6DB': '\u2122' }
const HAS_PRIVATE = /[\uF8E8-\uF8EA\uF6D9-\uF6DB]/
const PRIVATE = /[\uF8E8-\uF8EA\uF6D9-\uF6DB]/g
function realSymbols<L extends { text: string; runs: Array<{ text: string }>; glyphs?: Glyph[] }>(line: L): L {
  if (!HAS_PRIVATE.test(line.text)) return line
  const fix = (t: string): string => t.replace(PRIVATE, (c) => SYMBOLS[c] ?? c)
  return { ...line, text: fix(line.text), runs: line.runs.map((r) => ({ ...r, text: fix(r.text) })), ...(line.glyphs ? { glyphs: line.glyphs.map((g) => ({ ...g, c: fix(g.c) })) } : {}) }
}
