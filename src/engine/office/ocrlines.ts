import { detectDirection } from '../bidi'
import { PdfError } from '../errors'
import { free, mupdf, type PdfDoc } from '../mupdf'
import { readLine } from '../ocr'
import { openOcr, type OcrEngine, type RgbaImage } from '../ocr/engine'
import type { StyledLine } from '../paragraphs'
import { UNMAPPED } from '../text'
import type { PageLines } from './build'
import type { Box } from './model'

/**
 * Lines the file maps to nothing, read by text recognition (docs/decisions.md §138). A font without
 * a usable ToUnicode map gives U+FFFD for its letters; §68 kept such lines as pictures of the line.
 * Old newspaper pages have hundreds of them (whole columns of body text), so the export had pictures
 * where the person wanted text. Each such line is drawn alone and read by the OCR engine; a confident
 * reading takes the line's place as text, in the line's box, size, colour and weight. A line the
 * recogniser is unsure of stays a picture, as before.
 */

export interface ReadOptions {
  signal?: AbortSignal
  progress?: (fraction: number, message?: string) => void
  /** Each line's reading and whether it became text (checks and tests). */
  seen?: (line: StyledLine, text: string, confidence: number, kept: boolean) => void
}

/** A reading below this stays a picture: a picture of the right words beats wrong text. */
const SURE = 0.8
/** The line is drawn this many pixels tall; the recogniser scales it to its own 48. */
const HEIGHT = 64
/** The line's box (the font's ascent to descent) is trimmed by this share of its height on each side: tight newspaper leading puts the next line's ink inside it. */
const TRIM = 0.06

const arabicLetter = /[؀-ۿ]/

/**
 * The band of the page a line's letters are drawn in: its box, trimmed, or at least from 0.85 of
 * its size above the baseline to 0.35 below. Fonts with bogus ascent and descent values (old Arabic
 * newspaper fonts) give a box 7 pt tall for 12 pt text, which cut off the tops and the dots and the
 * recogniser read "سوق أبوظبي" as "سوة أيوظب".
 */
function band(line: StyledLine): [number, number] {
  const h = line.box[3] - line.box[1]
  return [Math.min(line.box[1] + h * TRIM, line.baseline - line.size * 0.85), Math.max(line.box[3] - h * TRIM, line.baseline + line.size * 0.35)]
}

/**
 * The page drawn between x0 and x1 in the line's band, for the recogniser. A stretch of a line
 * between numbers is drawn with the numbers beside it blanked (`blank`: white left of the first x,
 * right of the second): no sliver of a digit is read as "1", and a narrow stretch gets white room
 * around it, so a lone "و" is read at all. Letters reaching past their boxes keep their ink.
 */
function drawn(page: mupdf.Page, line: StyledLine, x0 = line.box[0], x1 = line.box[2], blank?: [number, number]): RgbaImage | null {
  const [top, bottom] = band(line)
  const pad = Math.max((bottom - top) * 0.25, blank ? ((bottom - top) * 1.5 - (x1 - x0)) / 2 : 0)
  const b: Box = [x0 - pad, top, x1 + pad, bottom]
  if (b[2] - b[0] < 2 || b[3] - b[1] < 2) return null
  const s = HEIGHT / (b[3] - b[1])
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [Math.floor(b[0] * s), Math.floor(b[1] * s), Math.ceil(b[2] * s), Math.ceil(b[3] * s)], false)
  const device = new mupdf.DrawDevice(mupdf.Matrix.scale(s, s), pixmap)
  try {
    pixmap.clear(255)
    page.run(device, mupdf.Matrix.identity)
    device.close()
    const w = pixmap.getWidth()
    const height = pixmap.getHeight()
    const rgb = pixmap.getPixels()
    const rgba = new Uint8Array(w * height * 4).fill(255)
    // Columns kept: all, but the numbers' side of a stretch.
    const left = blank ? Math.max(0, Math.round(blank[0] * s) - Math.floor(b[0] * s)) : 0
    const right = blank ? Math.min(w, Math.round(blank[1] * s) - Math.floor(b[0] * s)) : w
    for (let y = 0; y < height; y++)
      for (let x = left; x < right; x++) {
        const k = y * w + x
        rgba[k * 4] = rgb[k * 3]!
        rgba[k * 4 + 1] = rgb[k * 3 + 1]!
        rgba[k * 4 + 2] = rgb[k * 3 + 2]!
      }
    return { data: rgba, width: w, height }
  } catch {
    return null
  } finally {
    free(device, pixmap)
  }
}

/** A letter the page draws, where it is (its quad's bounds and middle height). */
type Glyph = { x0: number; x1: number; y: number; c: string }

/** Every letter the page draws but spaces, as its text map gives it (U+FFFD where it gives nothing). */
function pageGlyphs(page: mupdf.Page): Glyph[] {
  const out: Glyph[] = []
  let stext: mupdf.StructuredText | null = null
  try {
    stext = page.toStructuredText('preserve-whitespace')
    stext.walk({
      onChar(c: string, _origin: mupdf.Point, _font: mupdf.Font, _size: number, quad: mupdf.Quad) {
        if (!c.trim()) return
        const xs = [quad[0], quad[2], quad[4], quad[6]]
        const ys = [quad[1], quad[3], quad[5], quad[7]]
        out.push({ x0: Math.min(...xs), x1: Math.max(...xs), y: (Math.min(...ys) + Math.max(...ys)) / 2, c })
      }
    })
  } catch {
    /* nothing known: lines are read whole */
  } finally {
    free(stext)
  }
  return out
}

type DigitGroup = { x0: number; x1: number; text: string; percent?: boolean }

/** Marks kept as they are between two digits ("3-2", "1,250", "2.01", "10:30", "1/2"). */
const SEPARATOR = /^[.,:/-]$/

/**
 * The Western digit groups drawn in a line, left to right ("1606", "3-2", "2,3"): the Arabic
 * recogniser misses or misreads Western digits in Arabic lines ("1606" read as "٥"), while the
 * file's own text has them right even where its letters map to nothing. A narrow mark between two
 * digits that the file maps to some other mark (an old Arabic font's decimal comma comes out as "^")
 * is a separator, written as a comma, as such fonts draw it. A letter between them ends the number
 * ("4 و12" touches, and its waw comes out as "h"), and so does U+FFFD, which may be either. A "%" against the number
 * (left of it in Arabic, right of it in English) goes with it: "50%".
 */
function digitGroups(line: StyledLine, glyphs: Glyph[]): DigitGroup[] {
  const inside = glyphs.filter((g) => g.y > line.box[1] && g.y < line.box[3] && (g.x0 + g.x1) / 2 > line.box[0] && (g.x0 + g.x1) / 2 < line.box[2]).sort((a, b) => a.x0 - b.x0)
  const near = (from: number, to: number): boolean => to - from < line.size * 0.25
  const groups: DigitGroup[] = []
  let current: DigitGroup | null = null
  let between: Glyph | null = null
  let previous: Glyph | null = null
  for (const g of inside) {
    if (/^[0-9]$/.test(g.c)) {
      if (current && near(between ? between.x1 : current.x1, g.x0)) {
        if (between) current.text += SEPARATOR.test(between.c) ? between.c : ','
        current.text += g.c
        current.x1 = g.x1
      } else {
        if (current) groups.push(current)
        const percent = previous?.c === '%' && near(previous.x1, g.x0)
        current = { x0: percent ? previous!.x0 : g.x0, x1: g.x1, text: g.c, percent }
      }
      between = null
    } else if (current && !between && g.c === '%' && near(current.x1, g.x0)) {
      current.percent = true
      current.x1 = g.x1
      groups.push(current)
      current = null
    } else if (current && !between && near(current.x1, g.x0) && (SEPARATOR.test(g.c) || (!/\p{L}/u.test(g.c) && g.c !== UNMAPPED && g.x1 - g.x0 < line.size * 0.35))) between = g
    else {
      if (current) groups.push(current)
      current = null
      between = null
    }
    previous = g
  }
  if (current) groups.push(current)
  return groups.map((g) => ({ x0: g.x0, x1: g.x1, text: g.percent ? `${g.text}%` : g.text }))
}

/** Spaces as Arabic punctuation wants them after joining pieces; "و" joins the number after it ("و12"). */
const tidy = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .replace(/(^| )و (?=[0-9])/g, '$1و')
    .replace(/ ([،؛؟.,:!)»%])/g, '$1')
    .replace(/([(«]) /g, '$1')
    .trim()

const DIGITS_FIRST = /^[0-9٠-٩]+\s*/
const DIGITS_LAST = /\s*[0-9٠-٩]+$/

/**
 * An Arabic line with digits in it: the stretches between the digit groups are read on their own
 * and the digits put back from the file's text, in reading order (right to left). Null when no
 * stretch reads as anything: the line is then not known well enough to be text.
 */
async function withDigits(engine: OcrEngine, page: mupdf.Page, line: StyledLine, groups: DigitGroup[]): Promise<{ text: string; confidence: number } | null> {
  const confidences: number[] = []
  // The digits' ink may pass their boxes a little: blanked that much further.
  const margin = line.size * 0.08
  // A stretch's edge beside a group may hold a sliver of a digit ("مارس1"): digits read there go.
  const read = async (x0: number, x1: number, groupLeft: boolean, groupRight: boolean): Promise<string> => {
    // As narrow as a lone "و" between two numbers is still read; at the line's ends, a full stop is not worth it.
    if (x1 - x0 < line.size * (groupLeft && groupRight ? 0.2 : 0.4)) return ''
    const image = drawn(page, line, x0, x1, [groupLeft ? x0 + margin : -Infinity, groupRight ? x1 - margin : Infinity])
    if (!image) return ''
    const r = await readLine(engine, image, 'ar', false)
    let text = r.text.replace(/\s+/g, ' ').trim()
    // Between two numbers the file draws a letter here (a digit would be in a group): a lone "و"
    // reads as "9", unsure of itself; the file has settled it, so its doubt does not count.
    if (groupLeft && groupRight && /^[9٩]$/.test(text)) return 'و'
    // Read right to left when Arabic: its start is the stretch's right side.
    const rtl = arabicLetter.test(text)
    if (rtl ? groupRight : groupLeft) text = text.replace(DIGITS_FIRST, '')
    if (rtl ? groupLeft : groupRight) text = text.replace(DIGITS_LAST, '')
    // A mark or a sliver read as one to three Latin letters ("c", "cw") is not text of an Arabic line.
    if (/^[A-Za-z]{1,3}$/.test(text)) text = ''
    if (text) confidences.push(r.confidence)
    return text
  }
  const visual: string[] = []
  let left = line.box[0]
  for (const [i, g] of groups.entries()) {
    visual.push(await read(left, g.x0, i > 0, true))
    visual.push(g.text)
    left = g.x1
  }
  visual.push(await read(left, line.box[2], true, false))
  if (!confidences.length) return null
  // Stretches and groups were taken left to right; an Arabic line reads from the right.
  const text = tidy(visual.filter(Boolean).reverse().join(' '))
  return { text, confidence: Math.min(...confidences) }
}

/** The line as text read from its picture: one run in the line's own size, colour and weight. */
function asRead(line: StyledLine, text: string): StyledLine {
  const rtl = detectDirection(text) === 'rtl'
  const main = line.runs.slice().sort((a, b) => b.text.length - a.text.length)[0]
  // No font object: the PDF's font has no map for these letters, so keeping it (§135) would draw
  // the wrong glyphs. The family still guides the stand-in font.
  const run = { text, size: line.size, colour: line.colour, bold: line.bold, italic: line.italic, kind: line.kind, family: main?.family ?? '', font: '' }
  return { ...line, text, runs: [run], rtl, start: rtl ? line.box[2] : line.box[0], mixed: false, icons: undefined, marker: undefined }
}

/**
 * Reads every page's unreadable lines and moves the ones read with confidence into its readable
 * lines (in place). Without the recognition models (a build without them) nothing changes.
 * Returns how many lines became text.
 */
export async function readUnreadableLines(doc: PdfDoc, pages: PageLines[], options: ReadOptions = {}): Promise<{ read: number; left: number }> {
  const total = pages.reduce((n, p) => n + p.unreadable.length, 0)
  if (total === 0) return { read: 0, left: 0 }
  let engine: OcrEngine
  try {
    engine = await openOcr()
  } catch {
    return { read: 0, left: total }
  }
  let done = 0
  let read = 0
  try {
    for (const pl of pages) {
      if (!pl.unreadable.length) continue
      const page = doc.loadPage(pl.index)
      try {
        const glyphs = pageGlyphs(page)
        const left: StyledLine[] = []
        for (const line of pl.unreadable) {
          if (options.signal?.aborted) throw new PdfError('cancelled', 'Cancelled.')
          if (done % 4 === 0) options.progress?.(done / total, `${done + 1}/${total}`)
          done++
          const image = drawn(page, line)
          if (!image) {
            left.push(line)
            continue
          }
          // Numbers the file itself gives are put back below; others are read again on their own.
          const groups = digitGroups(line, glyphs)
          const whole = await readLine(engine, image, 'auto', groups.length === 0)
          let reading = { text: whole.text.replace(/\s+/g, ' ').trim(), confidence: whole.confidence }
          if (arabicLetter.test(reading.text)) {
            // No stretch read: the whole-line reading has its numbers in doubt, so the line stays a picture.
            if (groups.length) reading = (await withDigits(engine, page, line, groups)) ?? { text: '', confidence: 0 }
          }
          const sure = !!reading.text && reading.confidence >= SURE && /[\p{L}\p{N}]/u.test(reading.text)
          options.seen?.(line, reading.text, reading.confidence, sure)
          if (sure) {
            pl.lines.push(asRead(line, reading.text))
            read++
          } else left.push(line)
        }
        // Paragraphs are found from where lines stand (paragraphs.ts sorts them), so the read ones only join the list.
        pl.unreadable = left
      } finally {
        free(page)
      }
    }
    options.progress?.(1)
  } finally {
    await engine.release()
  }
  return { read, left: total - read }
}
