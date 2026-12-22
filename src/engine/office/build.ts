import { pageGeometry } from '../render'
import { free, mupdf, type PdfDoc } from '../mupdf'
import { paragraphs, styledLines, type Paragraph, type StyledLine, type StyleRun } from '../paragraphs'
import { foldString, UNMAPPED, unreadable, withoutUnmapped } from '../text'
import { artPicture, placedPicture, regionPicture } from './art'
import { asWestern, hasIndicDigits, westernDrawnFonts, type WesternDigits } from './digitshapes'
import { pageDrawings, type Drawing } from './drawings'
import type { Block, Box, DocModel, LineBlock, PageModel, ParagraphBlock, PictureBlock, ShapeBlock, TableBlock, TableCell } from './model'
import { scene, type StyledGrid } from './scene'

/**
 * PDF pages → the Office model (docs/research-pdf-to-office.md §6.2, phase A): lines with
 * their style runs (paragraphs.ts), running headers and footers found across pages, ruled
 * tables from the page's lines, pictures, paragraphs with headings and list items, and the
 * reading order by cutting the page into bands and columns (X-Y cut; columns right to left
 * on Arabic pages).
 */

export interface BuildOptions {
  pages?: number[]
  /** Remove tatweel used to stretch words (a Word paragraph justifies itself). */
  removeTatweel: boolean
  digits: 'keep' | 'western' | 'arabic'
  /**
   * Positioned writers (PowerPoint, Word "keep the look"): each page's drawings as shapes, tables
   * with their rules and fills, art and pictures as drawn (scene.ts, art.ts).
   */
  art?: boolean
  /** Flowing writers: drawings with many parts (a chart, a logo) become pictures, their labels with them. */
  figures?: boolean
  /**
   * The writer embeds the PDF's own fonts (keepfonts.ts, §135): text in a font whose map gives the
   * wrong letters is then kept as it is, since the kept font draws it right (§138).
   */
  keepFonts?: boolean
  /** Set by buildModel (digits 'keep'): fonts that draw Arabic-Indic digit codes as Western digits (digitshapes.ts). */
  westernDigits?: WesternDigits
}

interface Extras {
  pictures: PictureBlock[]
  /** Pixels of each picture (same order): how sharp to draw it again. */
  pixels: number[]
  /** Every drawing's box (for charts and logos). */
  vectors: Box[]
  segments: { h: Array<{ y: number; x0: number; x1: number }>; v: Array<{ x: number; y0: number; y1: number }> }
}

/**
 * A picture as the page shows it, on white: turned as placed, its soft mask applied (the picture
 * drawn through it), any colour space in RGB. The raw pixels
 * kept a logo's transparent part black (a red word mark on a black box) and lost CMYK pictures.
 */
function flattened(image: mupdf.Image, placed: mupdf.Matrix, box: Box): mupdf.Pixmap {
  const w = box[2] - box[0]
  const h = box[3] - box[1]
  const scale = Math.min(4, Math.max(1, Math.sqrt((image.getWidth() * image.getHeight()) / (w * h))))
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))], false)
  const ctm = mupdf.Matrix.concat(placed, mupdf.Matrix.concat(mupdf.Matrix.translate(-box[0], -box[1]), mupdf.Matrix.scale(scale, scale)))
  const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap)
  const mask = image.getMask()
  try {
    pixmap.clear(255)
    // MuPDF holds a soft mask as an image of coverage only: it clips (filling it is refused).
    if (mask) device.clipImageMask(mask, ctm)
    device.fillImage(image, ctm, 1)
    if (mask) device.popClip()
    device.close()
    return pixmap
  } catch (error) {
    free(pixmap)
    throw error
  } finally {
    free(device, mask)
  }
}

/**
 * Soft and smooth: neighbouring pixels differ little on average (a blurred shadow, a glow), where a
 * photo, a chart or a logo has edges. On RGB pixels, sampled.
 */
function smooth(pixmap: mupdf.Pixmap): boolean {
  const px = pixmap.getPixels()
  const n = pixmap.getNumberOfComponents()
  const stride = pixmap.getStride()
  const w = pixmap.getWidth()
  const h = pixmap.getHeight()
  if (w < 4 || h < 4 || n < 3) return false
  const step = Math.max(1, Math.floor(Math.max(w, h) / 200))
  let sum = 0
  let count = 0
  for (let y = 0; y < h - 1; y += step)
    for (let x = 0; x < w - 1; x += step) {
      const i = y * stride + x * n
      const right = i + n
      const below = i + stride
      for (let c = 0; c < 3; c++) sum += Math.abs(px[i + c]! - px[right + c]!) + Math.abs(px[i + c]! - px[below + c]!)
      count += 6
    }
  return count > 0 && sum / count < 1.5
}

/** Relative luminance (0 black, 1 white) of an sRGB colour with channels 0..1. */
function luminance(c: readonly number[]): number {
  const lin = (v: number): number => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(c[0]!) + 0.7152 * lin(c[1]!) + 0.0722 * lin(c[2]!)
}

/**
 * Flowing writers put every line on white paper, leaving the page's drawings out: light text drawn
 * on a dark card or band would vanish (white letters on white). Such a line takes the colour of the
 * ground it was drawn on, read from the page as rendered just around the line (decisions §137).
 * Light text on a light ground stays as it is.
 */
export function readableOnWhite(doc: PdfDoc, pageIndex: number, lines: StyledLine[]): StyledLine[] {
  const light = (c: readonly number[]): boolean => luminance(c) > 0.45
  if (!lines.some((l) => light(l.colour) || l.runs.some((r) => light(r.colour)))) return lines
  let page: mupdf.Page | null = null
  let pixmap: mupdf.Pixmap | null = null
  try {
    page = doc.loadPage(pageIndex)
    const b = page.getBounds()
    const k = Math.min(1, 1200 / Math.max(1, b[2] - b[0], b[3] - b[1]))
    pixmap = page.toPixmap(mupdf.Matrix.scale(k, k), mupdf.ColorSpace.DeviceRGB, false, true)
    const px = pixmap.getPixels()
    const n = pixmap.getNumberOfComponents()
    const stride = pixmap.getStride()
    const [w, h, ox, oy] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getX(), pixmap.getY()]
    // The ground: the middle colour of a ring just outside the line's box.
    const ground = (box: Box): [number, number, number] | null => {
      const pad = Math.max(1.5, (box[3] - box[1]) * 0.15)
      const [x0, y0, x1, y1] = [Math.floor((box[0] - pad) * k) - ox, Math.floor((box[1] - pad) * k) - oy, Math.ceil((box[2] + pad) * k) - ox, Math.ceil((box[3] + pad) * k) - oy]
      const reds: number[] = []
      const greens: number[] = []
      const blues: number[] = []
      const take = (x: number, y: number): void => {
        if (x < 0 || y < 0 || x >= w || y >= h) return
        const i = y * stride + x * n
        reds.push(px[i]!)
        greens.push(px[i + 1]!)
        blues.push(px[i + 2]!)
      }
      for (let x = x0; x <= x1; x++) (take(x, y0), take(x, y1))
      for (let y = y0 + 1; y < y1; y++) (take(x0, y), take(x1, y))
      if (reds.length < 8) return null
      const mid = (v: number[]): number => v.sort((p, q) => p - q)[v.length >> 1]! / 255
      return [mid(reds), mid(greens), mid(blues)]
    }
    return lines.map((l) => {
      if (!light(l.colour) && !l.runs.some((r) => light(r.colour))) return l
      const g = ground(l.box)
      if (!g || luminance(g) > 0.3) return l
      const fix = (c: [number, number, number]): [number, number, number] => (light(c) ? g : c)
      return { ...l, colour: fix(l.colour), runs: l.runs.map((r) => ({ ...r, colour: fix(r.colour) })), ...(l.marker ? { marker: { ...l.marker, runs: l.marker.runs.map((r) => ({ ...r, colour: fix(r.colour) })) } } : {}) }
    })
  } catch {
    return lines
  } finally {
    free(pixmap, page)
  }
}

/**
 * Pictures and ruled lines of a page (MuPDF's walker, which gives both with their boxes, in the
 * order they are painted).
 *
 * Flowing writers leave the page's drawings out, so a picture painted only to sit under one (a
 * card's shadow: soft and smooth, mostly covered by the card's fill painted after it) is left out
 * too: alone it came out as a dark blurred box where the card was (decisions §137).
 */
function extras(doc: PdfDoc, pageIndex: number, decode: boolean): Extras {
  const page = doc.loadPage(pageIndex)
  const stext = page.toStructuredText('preserve-images,vectors')
  const out: Extras = { pictures: [], pixels: [], vectors: [], segments: { h: [], v: [] } }
  // Paint order of each picture and filled drawing, and which pictures could be a shadow.
  let painted = 0
  const pictureOrder: number[] = []
  const soft: boolean[] = []
  const fills: Array<{ box: Box; order: number }> = []
  try {
    stext.walk({
      onImageBlock(bbox: mupdf.Rect, m: mupdf.Matrix, image: mupdf.Image) {
        const w = bbox[2] - bbox[0]
        const h = bbox[3] - bbox[1]
        if (w < 6 || h < 6) return
        try {
          const box: Box = [bbox[0], bbox[1], bbox[2], bbox[3]]
          if (!decode) {
            // Drawn again from the page later (art.ts): only its place and size are needed.
            out.pictures.push({ kind: 'picture', box, data: new Uint8Array(0), type: 'png', width: image.getWidth(), height: image.getHeight() })
            out.pixels.push(image.getWidth() * image.getHeight())
            return
          }
          let pixmap: mupdf.Pixmap
          try {
            pixmap = flattened(image, m, box)
          } catch {
            // As stored, then: a picture is better with a dark corner than left out.
            pixmap = image.toPixmap()
          }
          try {
            const data = pixmap.asPNG()
            out.pictures.push({ kind: 'picture', box, data, type: 'png', width: pixmap.getWidth(), height: pixmap.getHeight() })
            out.pixels.push(image.getWidth() * image.getHeight())
            pictureOrder.push(painted++)
            soft.push(smooth(pixmap))
          } finally {
            free(pixmap)
          }
        } catch {
          /* a picture MuPDF cannot decode is left out */
        }
      },
      onVector(bbox: mupdf.Rect, flags: { isStroked: boolean; isRectangle: boolean }) {
        const [x0, y0, x1, y1] = bbox
        const w = x1 - x0
        const h = y1 - y0
        if (w > 0.2 || h > 0.2) out.vectors.push([x0, y0, x1, y1])
        if (!flags.isStroked && w > 6 && h > 6) fills.push({ box: [x0, y0, x1, y1], order: painted++ })
        if (h <= 2.5 && w >= 8) out.segments.h.push({ y: (y0 + y1) / 2, x0, x1 })
        else if (w <= 2.5 && h >= 8) out.segments.v.push({ x: (x0 + x1) / 2, y0, y1 })
        else if (flags.isStroked && flags.isRectangle && w >= 8 && h >= 8) {
          out.segments.h.push({ y: y0, x0, x1 }, { y: y1, x0, x1 })
          out.segments.v.push({ x: x0, y0, y1 }, { x: x1, y0, y1 })
        }
      }
    })
  } finally {
    free(stext, page)
  }
  if (decode && fills.length) {
    const area = (b: Box): number => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1])
    const under = (i: number): boolean => {
      const p = out.pictures[i]!.box
      return (
        soft[i]! &&
        fills.some((f) => f.order > pictureOrder[i]! && f.box[0] >= p[0] - 1 && f.box[1] >= p[1] - 1 && f.box[2] <= p[2] + 1 && f.box[3] <= p[3] + 1 && area(f.box) >= area(p) * 0.6)
      )
    }
    const keep = out.pictures.map((_, i) => !under(i))
    out.pictures = out.pictures.filter((_, i) => keep[i])
    out.pixels = out.pixels.filter((_, i) => keep[i])
  }
  return out
}

/**
 * A line kept as a picture rather than text (§68): most of its letters map to nothing (a font
 * without a usable ToUnicode map), or a whole word does — dropping it would lose the word (a
 * fuel price whose grade name is unmapped, in a business newspaper). A lone U+FFFD is only left out of the text.
 */
/**
 * A letter the file maps to nothing *inside a word* means the line's own text is broken (an old
 * newspaper page whose fonts map some letters to nothing): the line is its picture. Cropping just that
 * letter (an icon's treatment, paragraphs.ts) laid it over the words set again in another font, and
 * headlines came out doubled ("أمأريكا"). An icon stands apart: a space or the line's end beside it.
 */
const BROKEN_WORD = new RegExp(`[\\p{L}\\p{M}\\p{N}]${UNMAPPED}|${UNMAPPED}[\\p{L}\\p{M}\\p{N}]`, 'u')
export const pictureLine = (text: string): boolean => unreadable(text) || text.includes(UNMAPPED + UNMAPPED) || BROKEN_WORD.test(text)

/**
 * Letters ordinary text is made of: ASCII letters, digits and the usual punctuation, Arabic (every
 * block), dashes, quotes, bullets and the ellipsis, the no-break space, guillemets. Code points,
 * not a pattern, so no invisible mark can slip into the source (CLAUDE.md).
 */
const PLAIN: Array<[number, number]> = [
  [0x20, 0x5a],
  [0x61, 0x7a],
  [0xa0, 0xa0],
  [0xab, 0xab],
  [0xbb, 0xbb],
  [0x600, 0x6ff],
  [0x750, 0x77f],
  [0x8a0, 0x8ff],
  [0xfb50, 0xfdff],
  [0xfe70, 0xfeff],
  [0x2010, 0x2027],
  [0xfffd, 0xfffd]
]
/** ASCII marks text rarely has, which old Arabic fonts' codes are full of (the tatweel comes out as "`"). */
const RARE_ASCII = new Set([...'`^~|\\{}<>[]_'])
const odd = (c: string): boolean => {
  const cp = c.codePointAt(0)!
  return RARE_ASCII.has(c) || !PLAIN.some(([a, b]) => cp >= a && cp <= b)
}

/**
 * Fonts whose text map gives the wrong letters (§138): old Arabic newspaper fonts map their glyphs
 * to Latin-1 and symbol codes ("IQGó```°U" for "صدارة"), so the text is gibberish while the page
 * looks right. Measured on 15 real papers: such fonts have 26–67 % odd letters, every other font
 * under 2 % (accented French would be under 10 %).
 */
export function garbledFonts(lines: StyledLine[]): Set<string> {
  const count = new Map<string, { n: number; odd: number }>()
  for (const l of lines)
    for (const r of l.runs) {
      const c = count.get(r.font) ?? { n: 0, odd: 0 }
      for (const ch of r.text) {
        if (!ch.trim() || ch === UNMAPPED) continue
        c.n++
        if (odd(ch)) c.odd++
      }
      count.set(r.font, c)
    }
  return new Set([...count].filter(([, c]) => c.n >= 8 && c.odd / c.n >= 0.2).map(([font]) => font))
}

/** Most of the line is in such a font and reads as gibberish (a line of only its digits is fine). */
export function garbledLine(line: StyledLine, fonts: Set<string>): boolean {
  if (!fonts.size) return false
  let n = 0
  let inFonts = 0
  let strange = 0
  for (const r of line.runs)
    for (const ch of r.text) {
      if (!ch.trim() || ch === UNMAPPED) continue
      n++
      if (fonts.has(r.font)) inFonts++
      if (odd(ch)) strange++
    }
  return n > 0 && inFonts / n >= 0.5 && strange / n >= 0.15
}

/** Such lines grouped where they touch: a masthead of several lines is one area. */
function unreadableAreas(lines: StyledLine[]): Box[] {
  const areas: Array<{ box: Box; size: number }> = []
  for (const l of lines) {
    const box: Box = [...l.box]
    // Absorb every area this line reaches (and areas it joins together).
    for (let i = areas.length - 1; i >= 0; i--) {
      const a = areas[i]!
      const gap = Math.max(a.size, l.size) * 0.6
      if (box[0] <= a.box[2] + gap && a.box[0] <= box[2] + gap && box[1] <= a.box[3] + gap && a.box[1] <= box[3] + gap) {
        box[0] = Math.min(box[0], a.box[0])
        box[1] = Math.min(box[1], a.box[1])
        box[2] = Math.max(box[2], a.box[2])
        box[3] = Math.max(box[3], a.box[3])
        areas.splice(i, 1)
      }
    }
    areas.push({ box, size: l.size })
  }
  return areas.map((a) => a.box)
}

/**
 * The page as drawn inside a box (216 dpi, more for tiny print): what an unreadable line looks
 * like (§68). `clip` bounds it: the page, or a table cell inside its rules.
 */
type Crop = (box: Box, clip: Box) => PictureBlock | null

function cropPicture(doc: PdfDoc, pageIndex: number, box: Box, clip: Box): PictureBlock | null {
  const pad = 1.5
  const b: Box = [Math.max(clip[0], box[0] - pad), Math.max(clip[1], box[1] - pad), Math.min(clip[2], box[2] + pad), Math.min(clip[3], box[3] + pad)]
  if (b[2] - b[0] < 2 || b[3] - b[1] < 2) return null
  const s = Math.min(8, Math.max(3, 40 / (b[3] - b[1])))
  const page = doc.loadPage(pageIndex)
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [Math.floor(b[0] * s), Math.floor(b[1] * s), Math.ceil(b[2] * s), Math.ceil(b[3] * s)], false)
  const device = new mupdf.DrawDevice(mupdf.Matrix.scale(s, s), pixmap)
  try {
    pixmap.clear(255)
    page.run(device, mupdf.Matrix.identity)
    device.close()
    return { kind: 'picture', box: b, data: pixmap.asPNG(), type: 'png', width: pixmap.getWidth(), height: pixmap.getHeight() }
  } catch {
    return null
  } finally {
    free(device, pixmap, page)
  }
}

/** Values within `tolerance` of each other, as one (their mean), sorted. */
function cluster(values: number[], tolerance = 2): number[] {
  const sorted = [...values].sort((a, b) => a - b)
  const out: number[][] = []
  for (const v of sorted) {
    const last = out[out.length - 1]
    if (last && v - last[last.length - 1]! <= tolerance) last.push(v)
    else out.push([v])
  }
  return out.map((g) => g.reduce((s, v) => s + v, 0) / g.length)
}

interface Grid {
  box: Box
  xs: number[]
  ys: number[]
  v: Array<{ x: number; y0: number; y1: number }>
}

/** Ruled tables: horizontal and vertical rules that cross each other and enclose at least 2 × 2 cells. */
function findGrids(segments: Extras['segments']): Grid[] {
  const { h, v } = segments
  const parent = [...h.map((_, i) => i), ...v.map((_, i) => h.length + i)]
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)))
  const t = 2
  h.forEach((a, i) =>
    v.forEach((b, j) => {
      if (b.x >= a.x0 - t && b.x <= a.x1 + t && a.y >= b.y0 - t && a.y <= b.y1 + t) parent[root(i)] = root(h.length + j)
    })
  )
  const groups = new Map<number, { h: typeof h; v: typeof v }>()
  h.forEach((a, i) => {
    const g = groups.get(root(i)) ?? { h: [], v: [] }
    g.h.push(a)
    groups.set(root(i), g)
  })
  v.forEach((b, j) => {
    const g = groups.get(root(h.length + j)) ?? { h: [], v: [] }
    g.v.push(b)
    groups.set(root(h.length + j), g)
  })
  const grids: Grid[] = []
  for (const g of groups.values()) {
    const ys = cluster(g.h.map((s) => s.y))
    const xs = cluster(g.v.map((s) => s.x))
    if (ys.length < 3 || xs.length < 3) continue
    grids.push({ box: [xs[0]!, ys[0]!, xs[xs.length - 1]!, ys[ys.length - 1]!], xs, ys, v: g.v })
  }
  return grids
}

const ARABIC = /[؀-ۿݐ-ݿࢠ-ࣿ]/g
const LATIN = /[A-Za-zÀ-ɏ]/g
const arabicCount = (s: string): number => s.match(ARABIC)?.length ?? 0
const latinCount = (s: string): number => s.match(LATIN)?.length ?? 0

/** Codes XML may not carry: a page whose text map gives U+0008 after a full stop made a Word file Word refused to open. */
const NOT_XML = new RegExp(`[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F${String.fromCodePoint(0xfffe, 0xffff)}]`, 'g')
export const xmlSafe = (text: string): string => text.replace(NOT_XML, '')

/** The person's choices for text: tatweel removed, digits in one form. */
export function asChosen(text: string, options: Pick<BuildOptions, 'removeTatweel' | 'digits'>): string {
  let t = text
  if (options.removeTatweel) t = t.replace(/ـ+/g, '')
  if (options.digits === 'western') t = t.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
  else if (options.digits === 'arabic') t = t.replace(/[0-9]/g, (d) => String.fromCharCode(0x0660 + Number(d)))
  return t
}

// A stray letter the file maps to nothing (U+FFFD) is not text (§68).
const normalise = (text: string, options: BuildOptions): string => asChosen(xmlSafe(withoutUnmapped(text)).normalize('NFKC'), options)

const sameStyle = (a: StyleRun, b: StyleRun): boolean =>
  a.bold === b.bold && a.italic === b.italic && Math.abs(a.size - b.size) < 0.6 && a.family === b.family && a.kind === b.kind && a.colour.every((v, i) => Math.abs(v - b.colour[i]!) < 0.02) && a.link === b.link

const BULLET = /^([•▪◦‣●○■□·\-–*➢➤✓])\s*/u
const NUMBER = /^(\(?(?:\d{1,3}|[٠-٩]{1,3}|[a-zA-Z])[.)\-])\s+/u

/** Each line starting with a bullet or a number begins its own paragraph (a list item). */
function splitAtMarkers(p: Paragraph): Paragraph[] {
  const starts = p.lines.map((l, i) => i === 0 || BULLET.test(l.text) || NUMBER.test(l.text))
  if (starts.filter(Boolean).length <= 1) return [p]
  const out: Paragraph[] = []
  p.lines.forEach((line, i) => {
    if (starts[i]) out.push({ ...p, lines: [line], text: line.text, box: [...line.box], firstStart: line.start, restStart: line.start })
    else {
      const cur = out[out.length - 1]!
      cur.lines.push(line)
      cur.text += ` ${line.text}`
      cur.box = [Math.min(cur.box[0], line.box[0]), Math.min(cur.box[1], line.box[1]), Math.max(cur.box[2], line.box[2]), Math.max(cur.box[3], line.box[3])]
      cur.restStart = line.start
    }
  })
  return out
}

function paragraphBlock(p: Paragraph, options: BuildOptions): ParagraphBlock {
  // A soft hyphen the PDF drew at a line's end is a hyphen there (PowerPoint shows no soft hyphen,
  // and flowing text joins the word again only at a hyphen); anywhere else it is nothing.
  const soft = new RegExp(String.fromCharCode(0xad), 'g')
  // Digits kept as the page shows them: Arabic-Indic codes a font draws as Western digits are Western.
  const shown = (r: StyleRun): string => {
    const marks = options.westernDigits?.get(r.font)
    return marks ? asWestern(r.text, marks) : r.text
  }
  const lineEnds = p.lines.map((line) => {
    const runs = line.runs.map((r) => ({ ...r, text: shown(r).replace(soft, '') }))
    const last = runs[runs.length - 1]
    const original = line.runs[line.runs.length - 1]
    if (last && original && original.text.trimEnd().endsWith(String.fromCharCode(0xad))) last.text = last.text.trimEnd() + '-'
    return { ...line, runs }
  })
  const clean = (runs: StyleRun[]): StyleRun[] => runs.map((r) => ({ ...r, text: normalise(r.text, options) })).filter((r) => r.text.length > 0)
  const lines: LineBlock[] = lineEnds.map((line) =>
    line.marker
      ? {
          runs: clean(line.runs.slice(line.marker.runs.length)),
          box: line.marker.textBox,
          baseline: line.baseline,
          marker: { runs: clean(line.marker.runs.map((r) => ({ ...r, text: shown(r) }))), box: line.marker.box }
        }
      : { runs: clean(line.runs), box: line.box, baseline: line.baseline }
  )
  const runs: StyleRun[] = []
  lineEnds.forEach((line, i) => {
    const next = lineEnds[i + 1]
    const lineRuns = line.runs.map((r) => ({ ...r }))
    const last = lineRuns[lineRuns.length - 1]
    // A Latin word broken with a hyphen at the line's end is joined again.
    const hyphen = !!next && !line.rtl && !!last && /[a-z]-$/.test(last.text) && /^[a-z]/.test(next.text)
    if (last) last.text = hyphen ? last.text.slice(0, -1) : last.text + (next ? ' ' : '')
    for (const r of lineRuns) {
      const prev = runs[runs.length - 1]
      if (prev && sameStyle(prev, r)) prev.text += r.text
      else runs.push(r)
    }
  })
  for (const r of runs) r.text = normalise(r.text, options)
  let list: ParagraphBlock['list'] = null
  let marker = ''
  const first = runs[0]
  if (first) {
    const b = BULLET.exec(first.text)
    const n = b ? null : NUMBER.exec(first.text)
    if (b) {
      list = 'bullet'
      first.text = first.text.slice(b[0].length)
    } else if (n && p.lines.length >= 1 && first.text.length > n[0].length) {
      list = 'number'
      marker = n[1]!
      first.text = first.text.slice(n[0].length)
    }
  }
  const size = p.style.size
  const indent = p.style.rtl ? p.restStart - p.firstStart : p.firstStart - p.restStart
  return {
    kind: 'paragraph',
    box: p.box,
    runs: runs.filter((r) => r.text.length > 0),
    lines,
    rtl: p.style.rtl,
    alignment: p.alignment,
    heading: 0,
    list,
    marker,
    lineHeight: p.lines.length > 1 ? p.pitch / size : 1.2,
    // Measured from the start edge: lines hanging from the end edge or centred have no indent.
    firstIndent: Math.abs(indent) > 2 && (p.alignment === 'start' || p.alignment === 'justify') ? indent : 0
  }
}

/**
 * A cell's paragraph that sits against the cell's end edge (an Arabic line at a left-to-right table's
 * left, an amount at the right) hangs from that edge: anchored at its start, the wider substitute font
 * pushed it out of the cell or made it wrap. One short line alone cannot tell its alignment otherwise.
 */
function alignedInCell(p: ParagraphBlock, cell: Box): ParagraphBlock {
  if (p.alignment !== 'start' || p.lines.length === 0) return p
  const left = Math.min(...p.lines.map((l) => l.box[0])) - cell[0]
  const right = cell[2] - Math.max(...p.lines.map((l) => l.box[2]))
  const [near, far] = p.rtl ? [left, right] : [right, left]
  const size = Math.max(1, ...p.lines.flatMap((l) => l.runs.map((r) => r.size)))
  return near < far * 0.5 && near < size * 1.5 ? { ...p, alignment: 'end', firstIndent: 0 } : p
}

/** `unmapped`: the table's lines kept as pictures (§68), cropped cell by cell inside the rules. */
function tableBlock(grid: Grid, lines: StyledLine[], unmapped: StyledLine[], crop: Crop, options: BuildOptions): TableBlock {
  const { xs, ys } = grid
  const rows: TableCell[][] = []
  const inCell = (l: StyledLine, r: number, c0: number, c1: number): boolean => {
    const cx = (l.box[0] + l.box[2]) / 2
    const cy = (l.box[1] + l.box[3]) / 2
    return cx >= xs[c0]! && cx <= xs[c1]! && cy >= ys[r]! && cy <= ys[r + 1]!
  }
  for (let r = 0; r + 1 < ys.length; r++) {
    const mid = (ys[r]! + ys[r + 1]!) / 2
    const row: TableCell[] = []
    for (let c = 0; c + 1 < xs.length; ) {
      // Where no rule separates two cells of this row, they are one cell spanning both.
      let end = c + 1
      while (end + 1 < xs.length && !grid.v.some((s) => Math.abs(s.x - xs[end]!) <= 2 && s.y0 - 2 <= mid && s.y1 + 2 >= mid)) end++
      const cellLines = lines.filter((l) => inCell(l, r, c, end))
      // Inside the cell's rules (a rule is about a point wide), so the crop shows none of them.
      const inside: Box = [xs[c]! + 1, ys[r]! + 1, xs[end]! - 1, ys[r + 1]! - 1]
      const pictures = unreadableAreas(unmapped.filter((l) => inCell(l, r, c, end)))
        .map((area) => crop(area, inside))
        .filter((p): p is PictureBlock => p !== null)
      row.push({ paragraphs: paragraphs(cellLines, true).map((p) => alignedInCell(paragraphBlock(p, options), inside)), pictures, span: end - c })
      c = end
    }
    rows.push(row)
  }
  const text = lines.map((l) => l.text).join(' ')
  const rtl = arabicCount(text) > latinCount(text)
  const columns = xs.slice(1).map((x, i) => x - xs[i]!)
  const rowHeights = ys.slice(1).map((y, i) => y - ys[i]!)
  // Word lays out an RTL table's first column on the right: give it the cells right to left.
  return rtl ? { kind: 'table', box: grid.box, columns: columns.reverse(), rowHeights, rows: rows.map((row) => [...row].reverse()), rtl } : { kind: 'table', box: grid.box, columns, rowHeights, rows, rtl }
}

/**
 * A table as drawn (positioned writers): its cells where the rules put them, left to right, each with
 * its rules and fill. Cells with no rule between them that a line of text crosses are one cell.
 */
function placedTable(grid: StyledGrid, lines: StyledLine[], unmapped: StyledLine[], crop: Crop, options: BuildOptions): TableBlock {
  const { xs, ys } = grid
  const cols = xs.length - 1
  const centre = (l: StyledLine): [number, number] => [(l.box[0] + l.box[2]) / 2, (l.box[1] + l.box[3]) / 2]
  const rowOf = (l: StyledLine): number => {
    const y = centre(l)[1]
    const r = ys.findIndex((top, i) => i < ys.length - 1 && y >= top && y < ys[i + 1]!)
    return r < 0 ? (y < ys[0]! ? 0 : ys.length - 2) : r
  }
  const rows: TableCell[][] = []
  for (let r = 0; r + 1 < ys.length; r++) {
    const rowLines = lines.filter((l) => rowOf(l) === r)
    const rowUnmapped = unmapped.filter((l) => rowOf(l) === r)
    const crossed = (i: number): boolean => [...rowLines, ...rowUnmapped].some((l) => l.box[0] < xs[i]! - 2 && l.box[2] > xs[i]! + 2)
    const row: TableCell[] = []
    for (let c = 0; c < cols; ) {
      let end = c + 1
      while (end < cols && !grid.v[r]![end] && crossed(end)) end++
      const box: Box = [xs[c]!, ys[r]!, xs[end]!, ys[r + 1]!]
      const inCell = (l: StyledLine): boolean => {
        const x = centre(l)[0]
        return (c === 0 || x >= xs[c]!) && (end === cols || x < xs[end]!)
      }
      // Inside the cell's rules (a rule is about a point wide), so a crop shows none of them.
      const inside: Box = [box[0] + 1, box[1] + 1, box[2] - 1, box[3] - 1]
      const pictures = unreadableAreas(rowUnmapped.filter(inCell))
        .map((area) => crop(area, inside))
        .filter((p): p is PictureBlock => p !== null)
      const first = (rules: Array<StyledGrid['h'][number][number]>): StyledGrid['h'][number][number] => rules.find((x) => x) ?? null
      row.push({
        paragraphs: paragraphs(rowLines.filter(inCell), true).map((p) => alignedInCell(paragraphBlock(p, options), box)),
        pictures,
        span: end - c,
        box,
        borders: { top: first(grid.h[r]!.slice(c, end)), bottom: first(grid.h[r + 1]!.slice(c, end)), left: grid.v[r]![c] ?? null, right: grid.v[r]![end] ?? null },
        shading: grid.shading[r]![c] ?? null
      })
      c = end
    }
    rows.push(row)
  }
  const text = lines.map((l) => l.text).join(' ')
  return {
    kind: 'table',
    box: grid.box,
    columns: xs.slice(1).map((x, i) => x - xs[i]!),
    rowHeights: ys.slice(1).map((y, i) => y - ys[i]!),
    rows,
    rtl: arabicCount(text) > latinCount(text),
    placed: true
  }
}

const shapeOf = (d: Drawing): ShapeBlock => ({ kind: 'shape', box: d.box, order: d.call, geometry: d.kind, ops: d.ops, fill: d.fill, stroke: d.stroke, evenOdd: d.evenOdd })

/**
 * A block's letters' own height: a line's box runs from its font's ascent to its descent, so display
 * type set tight overlaps the boxes of the lines beside it though its letters do not.
 */
function letterBox(b: Block): Box {
  if (b.kind !== 'paragraph' || !b.lines.length) return b.box
  const first = b.lines[0]!
  const last = b.lines[b.lines.length - 1]!
  return [b.box[0], first.baseline - mainSize(b) * 0.8, b.box[2], last.baseline + mainSize(b) * 0.2]
}

/**
 * Reading order: cut into columns where a gutter runs the whole height, else into bands; recurse.
 * When the boxes cut nowhere, the letters still may: a letters page's centred standfirst sat under
 * its title (their boxes overlapped by 4 pt) and between its columns, its widest line touching both
 * of their edges; with neither cut, the page was read row by row across all three columns.
 */
function readingOrder(blocks: Block[], rtl: boolean, pageWidth: number): Block[] {
  if (blocks.length <= 1) return blocks
  return (
    cutOrder(blocks, rtl, pageWidth, (b) => b.box, 8, 1, false) ??
    cutOrder(blocks, rtl, pageWidth, letterBox, -1, 0, true) ??
    // Neither cuts: side by side in reading direction, top to bottom.
    [...blocks].sort((a, b) => a.box[1] - b.box[1]).sort((a, b) => (Math.abs(a.box[1] - b.box[1]) < 4 ? (rtl ? b.box[2] - a.box[2] : a.box[0] - b.box[0]) : 0))
  )
}

/**
 * One cut of readingOrder, with boxes from `boxOf`, columns at least `gutter` apart and bands `lead`:
 * null if neither cuts. With `widest`, bands are cut only at their widest gap and what is left is
 * ordered afresh: letters' heights leave hairline gaps between a standfirst's own lines and between a
 * row of column headings and their text, and cutting at every one read those headings across the page.
 */
function cutOrder(blocks: Block[], rtl: boolean, pageWidth: number, boxOf: (b: Block) => Box, gutter: number, lead: number, widest: boolean): Block[] | null {
  const boxes = new Map(blocks.map((b) => [b, boxOf(b)]))
  const at = (b: Block): Box => boxes.get(b)!
  const byLeft = [...blocks].sort((a, b) => at(a)[0] - at(b)[0])
  const columns: Block[][] = []
  let right = -Infinity
  for (const b of byLeft) {
    if (columns.length && at(b)[0] < right + gutter) {
      columns[columns.length - 1]!.push(b)
      right = Math.max(right, at(b)[2])
    } else {
      columns.push([b])
      right = at(b)[2]
    }
  }
  // Real columns are wide; a narrow strip (labels beside values) is read across, with the column
  // beside it: an invoice's "FROM" block came out line by line between its "Date of issue" pairs.
  // Columns whose paragraphs start on shared baselines are a table's or a form's, read row by row:
  // an Arabic invoice's labels and values left a gutter down the whole page.
  const width = (c: Block[]): number => Math.max(...c.map((b) => b.box[2])) - Math.min(...c.map((b) => b.box[0]))
  const baselineOf = (b: Block): number => (b.kind === 'paragraph' ? (b.lines[0]?.baseline ?? b.box[3]) : b.box[1])
  /** The share of `a`'s paragraphs that start on a baseline of `b`'s. */
  const shared = (a: Block[], b: Block[]): number => a.filter((x) => b.some((y) => Math.abs(baselineOf(x) - baselineOf(y)) < 2)).length / Math.max(1, a.length)
  // Columns that both hold wrapped text are text columns, though a magazine's grid starts them on
  // shared rows: a letters page's last row (a heading, a letter and its signature in each of three
  // columns) was read heading, heading, heading, letter, letter, letter.
  const wraps = (c: Block[]): boolean => c.some((b) => b.kind === 'paragraph' && b.lines.length >= 4)
  const rowsShared = (a: Block[], b: Block[]): boolean => Math.max(shared(a, b), shared(b, a)) >= 0.5 && !(wraps(a) && wraps(b))
  // A narrow column joins the neighbour it shares rows with (its values), else the one after it.
  const groups = columns.map((c) => [...c])
  for (let i = groups.findIndex((g) => width(g) <= pageWidth * 0.18); groups.length > 1 && i >= 0; i = groups.findIndex((g) => width(g) <= pageWidth * 0.18)) {
    const before = i > 0 ? shared(groups[i]!, groups[i - 1]!) : -1
    const after = i + 1 < groups.length ? shared(groups[i]!, groups[i + 1]!) : -1
    const j = after >= before ? i + 1 : i - 1
    const a = Math.min(i, j)
    groups.splice(a, 2, [...groups[a]!, ...groups[a + 1]!])
  }
  if (groups.length > 1 && !groups.some((g, i) => i > 0 && rowsShared(groups[i - 1]!, g))) {
    return (rtl ? groups.reverse() : groups).flatMap((c) => readingOrder(c, rtl, pageWidth))
  }
  const byTop = [...blocks].sort((a, b) => at(a)[1] - at(b)[1])
  const bands: Block[][] = []
  const gaps: number[] = []
  let bottom = -Infinity
  for (const b of byTop) {
    if (bands.length && at(b)[1] < bottom + lead) {
      bands[bands.length - 1]!.push(b)
      bottom = Math.max(bottom, at(b)[3])
    } else {
      if (bands.length) gaps.push(at(b)[1] - bottom)
      bands.push([b])
      bottom = at(b)[3]
    }
  }
  if (bands.length < 2) return null
  if (!widest) return bands.flatMap((b) => readingOrder(b, rtl, pageWidth))
  const cut = gaps.indexOf(Math.max(...gaps)) + 1
  return [bands.slice(0, cut).flat(), bands.slice(cut).flat()].flatMap((b) => readingOrder(b, rtl, pageWidth))
}

/**
 * Areas drawn with many parts — a chart, a diagram, a logo made of shapes — with the short labels
 * around them: a flowing document shows them as pictures (their numbers and labels were scattered
 * as loose lines of text before). Table rules, backgrounds, underlines and lone boxes are not figures,
 * and an area with real text in it (a table with shaded rows, a callout) is not one either.
 */
function figureRegions(vectors: Box[], grids: Grid[], lines: StyledLine[], width: number, height: number): Box[] {
  const page = width * height
  const thin = (b: Box): boolean => b[2] - b[0] <= 2.5 || b[3] - b[1] <= 2.5
  const items = vectors.filter((b) => (b[2] - b[0]) * (b[3] - b[1]) < page * 0.25 && !grids.some((g) => b[0] >= g.box[0] - 2 && b[2] <= g.box[2] + 2 && b[1] >= g.box[1] - 2 && b[3] <= g.box[3] + 2))
  if (items.length < 6 || items.length > 2500) return []
  const near = (a: Box, b: Box, d: number): boolean => a[0] - d < b[2] && b[0] - d < a[2] && a[1] - d < b[3] && b[1] - d < a[3]
  const parent = items.map((_, i) => i)
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)))
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) if (near(items[i]!, items[j]!, 6)) parent[root(i)] = root(j)
  const groups = new Map<number, Box[]>()
  items.forEach((b, i) => groups.set(root(i), [...(groups.get(root(i)) ?? []), b]))
  const union = (bs: Box[]): Box => [Math.min(...bs.map((b) => b[0])), Math.min(...bs.map((b) => b[1])), Math.max(...bs.map((b) => b[2])), Math.max(...bs.map((b) => b[3]))]
  const regions: Box[] = []
  for (const g of groups.values()) {
    if (g.length < 6 || g.filter((b) => !thin(b)).length < 3) continue
    let box = union(g)
    if (box[2] - box[0] < 30 || box[3] - box[1] < 30 || (box[2] - box[0]) * (box[3] - box[1]) > page * 0.5) continue
    // Labels beside it (axis numbers, a legend) join it; text inside must be short labels only.
    for (let pass = 0; pass < 2; pass++) {
      const labels = lines.filter((l) => near(l.box, box, l.size * 1.2) && l.text.length <= 30)
      if (labels.length) box = union([box, ...labels.map((l) => l.box)])
      const others = items.filter((b) => near(b, box, 8) && (b[2] - b[0]) * (b[3] - b[1]) < (box[2] - box[0]) * (box[3] - box[1]))
      if (others.length) box = union([box, ...others])
    }
    const inside = lines.filter((l) => near(l.box, box, -1))
    const inked = inside.reduce((n, l) => n + (l.box[2] - l.box[0]) * (l.box[3] - l.box[1]), 0)
    if (inside.some((l) => l.text.length > 30) || inked > (box[2] - box[0]) * (box[3] - box[1]) * 0.12) continue
    regions.push([Math.max(0, box[0] - 2), Math.max(0, box[1] - 2), Math.min(width, box[2] + 2), Math.min(height, box[3] + 2)])
  }
  // Overlapping figures are one.
  const merged: Box[] = []
  for (const r of regions) {
    const hit = merged.findIndex((m) => near(m, r, 0))
    if (hit >= 0) merged[hit] = union([merged[hit]!, r])
    else merged.push(r)
  }
  return merged
}

/**
 * A page for positioned writers (decisions §118): its drawings as shapes, ruled tables with their
 * rules and fills, art and pictures drawn alone (scene.ts, art.ts); its text above, in paragraphs.
 */
function placedPage(doc: PdfDoc, pageIndex: number, width: number, height: number, kept: StyledLine[], unreadableLines: StyledLine[], crop: Crop, options: BuildOptions): PageModel {
  const found = scene(pageDrawings(doc, pageIndex), [...kept, ...unreadableLines].map((l) => l.box), width, height)
  let flowing = kept
  let unmapped = unreadableLines
  const tables: TableBlock[] = []
  for (const grid of found.grids) {
    const inside = (l: StyledLine): boolean => {
      const cx = (l.box[0] + l.box[2]) / 2
      const cy = (l.box[1] + l.box[3]) / 2
      return cx >= grid.box[0] && cx <= grid.box[2] && cy >= grid.box[1] && cy <= grid.box[3]
    }
    tables.push(placedTable(grid, flowing.filter(inside), unmapped.filter(inside), crop, options))
    flowing = flowing.filter((l) => !inside(l))
    unmapped = unmapped.filter((l) => !inside(l))
  }
  const shown = <T,>(p: T | null): p is T => p !== null
  const drawn: Array<ShapeBlock | PictureBlock> = [
    ...found.shapes.map(shapeOf),
    ...found.art.map((a) => artPicture(doc, pageIndex, a)).filter(shown),
    ...found.images.map((i) => placedPicture(doc, pageIndex, i, width, height)).filter(shown)
  ].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  // Lines the file maps to nothing (§68), and icons of an icon font (an envelope before an address), as drawn.
  const crops = unreadableAreas(unmapped)
    .map((area) => crop(area, [0, 0, width, height]))
    .filter(shown)
  for (const icon of kept.flatMap((l) => l.icons ?? [])) {
    const picture = crop([icon[0] - 0.5, icon[1] - 0.5, icon[2] + 0.5, icon[3] + 0.5], [0, 0, width, height])
    if (picture) crops.push(picture)
  }
  const text = kept.map((l) => l.text).join(' ')
  const rtl = arabicCount(text) > latinCount(text)
  const blocks: Block[] = [...paragraphs(flowing, true).flatMap(splitAtMarkers).map((p) => paragraphBlock(p, options)), ...tables, ...crops]
  return { width, height, rtl, drawn, blocks: readingOrder(blocks, rtl, width) }
}

/** "Page 3 of 10" → "page # of #": the same running line on every page, whatever its numbers. */
const runningKey = (text: string): string => foldString(text).replace(/[0-9٠-٩]+/g, '#').replace(/\s+/g, ' ').trim()

/** A page's lines as the model starts from them: readable ones, and those the file maps to nothing (§68). */
export interface PageLines {
  index: number
  geometry: { width: number; height: number }
  lines: StyledLine[]
  unreadable: StyledLine[]
  /** Lines not set across the page (sideways text): no writer's model has them, a sheet does. */
  turned: StyledLine[]
}

export function pageLinesOf(doc: PdfDoc, options: Pick<BuildOptions, 'pages' | 'keepFonts'> & { glyphs?: boolean }): PageLines[] {
  const targets = options.pages ?? Array.from({ length: doc.countPages() }, (_, i) => i)
  return targets.map((p) => {
    const read = styledLines(doc, p, { reading: true, links: true, glyphs: options.glyphs })
    const all = read.filter((l) => l.horizontal)
    // Lines the file maps to nothing are left out of the text and come back as pictures (§68),
    // unless text recognition read them first (ocrlines.ts, §138).
    // Gibberish from a font whose map gives the wrong letters is no better (§138): unless the
    // writer keeps that font (§135), which draws the right glyphs from those very codes.
    const garbled = options.keepFonts ? new Set<string>() : garbledFonts(all)
    const lost = (l: StyledLine): boolean => pictureLine(l.text) || garbledLine(l, garbled)
    const { width, height } = pageGeometry(doc, p)
    return { index: p, geometry: { width, height }, lines: all.filter((l) => !lost(l)), unreadable: all.filter(lost), turned: read.filter((l) => !l.horizontal) }
  })
}

export function buildModel(doc: PdfDoc, options: BuildOptions, pageLines: PageLines[] = pageLinesOf(doc, options)): DocModel {
  const targets = pageLines.map((pl) => pl.index)
  if (options.digits === 'keep') {
    const pages = pageLines.filter((pl) => pl.lines.some((l) => hasIndicDigits(l.text))).map((pl) => pl.index)
    if (pages.length) options = { ...options, westernDigits: westernDrawnFonts(doc, pages) }
  }

  // Running headers and footers: the same text in the top or bottom tenth of most pages.
  const seen = new Map<string, number>()
  for (const pl of pageLines) {
    const keys = new Set(pl.lines.filter((l) => l.box[3] < pl.geometry.height * 0.1 || l.box[1] > pl.geometry.height * 0.9).map((l) => `${l.box[1] < pl.geometry.height / 2 ? 'top' : 'bottom'}|${runningKey(l.text)}`))
    for (const k of keys) seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  const needed = Math.max(2, Math.ceil(targets.length * 0.6))
  // Placed writers keep every line where it is: no running header or footer is taken out.
  const running = new Set(options.art ? [] : [...seen].filter(([k, n]) => n >= needed && k.split('|')[1]).map(([k]) => k))
  let header: string | null = null
  let footer: string | null = null

  const pages: PageModel[] = pageLines.map((pl) => {
    const { width, height } = pl.geometry
    const kept: StyledLine[] = []
    for (const l of pl.lines) {
      const band = l.box[3] < height * 0.1 ? 'top' : l.box[1] > height * 0.9 ? 'bottom' : null
      if (band && running.has(`${band}|${runningKey(l.text)}`)) {
        // The page's own number in it becomes a page-number field.
        const n = String(pl.index + 1)
        const text = withoutUnmapped(l.text).replace(new RegExp(`(?<![0-9])${n}(?![0-9])`), '{page}')
        if (band === 'top') header ??= text
        else footer ??= text
        continue
      }
      kept.push(l)
    }
    const crop: Crop = (box, clip) => cropPicture(doc, pl.index, box, clip)
    if (options.art) return placedPage(doc, pl.index, width, height, kept, pl.unreadable, crop, options)
    const { pictures, vectors, segments } = extras(doc, pl.index, true)
    const grids = findGrids(segments)
    const tables: TableBlock[] = []
    let flowing = readableOnWhite(doc, pl.index, kept)
    let unmapped = pl.unreadable
    for (const grid of grids) {
      const inside = (l: StyledLine): boolean => {
        const cx = (l.box[0] + l.box[2]) / 2
        const cy = (l.box[1] + l.box[3]) / 2
        return cx >= grid.box[0] && cx <= grid.box[2] && cy >= grid.box[1] && cy <= grid.box[3]
      }
      const cellLines = flowing.filter(inside)
      const cellUnmapped = unmapped.filter(inside)
      if (cellLines.length + cellUnmapped.length === 0) continue
      tables.push(tableBlock(grid, cellLines, cellUnmapped, crop, options))
      flowing = flowing.filter((l) => !inside(l))
      unmapped = unmapped.filter((l) => !inside(l))
    }
    const text = kept.map((l) => l.text).join(' ')
    const rtl = arabicCount(text) > latinCount(text)
    const share = (p: PictureBlock): number => ((p.box[2] - p.box[0]) * (p.box[3] - p.box[1])) / (width * height)
    const within = (inner: Box, outer: Box, slack = 1): boolean => inner[0] >= outer[0] - slack && inner[2] <= outer[2] + slack && inner[1] >= outer[1] - slack && inner[3] <= outer[3] + slack
    // Charts and logos drawn as vectors, with their labels, as pictures (flowing writers).
    const figures: PictureBlock[] = []
    if (options.figures) {
      for (const region of figureRegions(vectors, grids, flowing, width, height)) {
        const picture = regionPicture(doc, pl.index, region)
        if (!picture) continue
        figures.push(picture)
        const centred = (l: StyledLine): boolean => within([(l.box[0] + l.box[2]) / 2, (l.box[1] + l.box[3]) / 2, (l.box[0] + l.box[2]) / 2, (l.box[1] + l.box[3]) / 2], region, 0)
        flowing = flowing.filter((l) => !centred(l))
        unmapped = unmapped.filter((l) => !centred(l))
      }
    }
    // A picture covering most of a page that has text is a background or a scan under its text.
    const behind = (p: PictureBlock): boolean => share(p) > 0.6 && kept.length > 3
    // Unreadable lines outside tables (§68): a page all in such a font is a large crop, not a background.
    const unreadableCrops = unreadableAreas(unmapped)
      .map((area) => crop(area, [0, 0, width, height]))
      .filter((p): p is PictureBlock => p !== null)
    // A long strip along the page's edge (a coloured bar) is decoration: flowing, it took a page of its own.
    const strip = (p: PictureBlock): boolean => {
      const [x0, y0, x1, y1] = p.box
      const edge = x0 < 3 || y0 < 3 || x1 > width - 3 || y1 > height - 3
      return edge && Math.max(x1 - x0, y1 - y0) > 6 * Math.min(x1 - x0, y1 - y0)
    }
    const shownPictures = pictures.filter((p) => !tables.some((t) => within(p.box, t.box)) && !behind(p) && !strip(p) && !figures.some((f) => within(p.box, f.box, 2)))
    shownPictures.push(...unreadableCrops, ...figures)
    const blocks: Block[] = [...paragraphs(flowing, true).flatMap(splitAtMarkers).map((p) => paragraphBlock(p, options)), ...tables, ...shownPictures]
    return { width, height, rtl, drawn: [], blocks: readingOrder(blocks, rtl, width) }
  })

  // Headings: bigger than body text; the biggest sizes are the higher levels.
  const sizes = new Map<number, number>()
  for (const page of pages)
    for (const b of page.blocks) if (b.kind === 'paragraph') for (const r of b.runs) sizes.set(Math.round(r.size * 2) / 2, (sizes.get(Math.round(r.size * 2) / 2) ?? 0) + r.text.length)
  const bodySize = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 11
  const headingSizes = [...new Set(pages.flatMap((p) => p.blocks.flatMap((b) => (b.kind === 'paragraph' ? [mainSize(b)] : []))))].filter((s) => s >= bodySize * 1.2).sort((a, b) => b - a)
  for (const page of pages)
    for (const b of page.blocks) {
      if (b.kind !== 'paragraph' || b.list) continue
      const s = mainSize(b)
      const length = b.runs.reduce((n, r) => n + r.text.length, 0)
      if (s >= bodySize * 1.2 && length < 200) b.heading = Math.min(3, headingSizes.indexOf(s) + 1) as 1 | 2 | 3
    }
  return { pages, header, footer, bodySize, ...(options.westernDigits ? { westernDigits: options.westernDigits } : {}) }
}

/** The size most of a paragraph's letters have. */
export function mainSize(b: ParagraphBlock): number {
  const by = new Map<number, number>()
  for (const r of b.runs) by.set(Math.round(r.size * 2) / 2, (by.get(Math.round(r.size * 2) / 2) ?? 0) + r.text.length)
  return [...by].sort((x, y) => y[1] - x[1])[0]?.[0] ?? 0
}
