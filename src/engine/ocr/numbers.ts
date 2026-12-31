import { cropImage, type OcrEngine, type PlacedChar, type Reading, type RgbaImage } from './engine'
import { inkSpans, type Span } from './ink'
import { visualToLogical } from './order'

/**
 * Numbers in an Arabic line, read a second time on their own (docs/decisions.md §164).
 *
 * The Arabic recogniser drops or misreads digits that stand beside Arabic words ("1606" came out as
 * "٥"), yet reads the same digits right when they are cut out of the line. So the first reading only
 * says where a number may stand; that stretch is read alone, and the words around it without it.
 * Measured on made-up scans in six fonts the rules were not tuned on: Western numbers 22 % → 95 % exactly right, Arabic-Indic 52 % → 67 %.
 */

const LETTER = /[ء-غف-يٮ-ۓa-zA-Z]/
const DIGIT = /[0-9٠-٩۰-۹]/
const WESTERN = /[0-9]/
const INDIC = /[٠-٩]/

/** Ink parted by less than this share of the line's height is one piece: a gap between words is wider. */
const PIECE_GAP = 0.15
/** A second reading less sure than this is not used. */
const SURE = 0.6
/** Arabic-Indic digits are also read this wide: their small ٠ and ١ need the room. */
const WIDE = 2

const count = (text: string, kind: RegExp): number => [...text].filter((c) => kind.test(c)).length
const textOf = (chars: readonly PlacedChar[]): string => chars.map((c) => c.char).join('')

/** A stretch that may hold a number: its ink, and how far around it may be cut without touching a neighbour. */
interface Stretch extends Span {
  from: number
  to: number
}

/**
 * Where a number may stand: ink the first reading gave digits for, or fewer letters than ink that
 * wide would hold (a number passed over altogether). Neighbouring pieces make one stretch, since
 * the gaps around ٠ and ١ are as wide as those between words.
 */
export function numberStretches(line: RgbaImage, chars: readonly PlacedChar[]): Stretch[] {
  const pieces = inkSpans(line, line.height * PIECE_GAP)
  const own: PlacedChar[][] = pieces.map(() => [])
  for (const c of chars) {
    if (c.char === ' ') continue
    let nearest = -1
    let distance = Infinity
    for (const [i, p] of pieces.entries()) {
      const d = c.x < p.left ? p.left - c.x : c.x > p.right ? c.x - p.right : 0
      if (d < distance) {
        distance = d
        nearest = i
      }
    }
    own[nearest]?.push(c)
  }
  const kinds = pieces.map((p, i) => {
    if (own[i]!.some((c) => DIGIT.test(c.char))) return 'digits'
    const letters = own[i]!.filter((c) => LETTER.test(c.char)).length
    return letters >= 1 && letters >= ((p.right - p.left) / line.height) * 0.9 ? 'word' : 'unread'
  })
  const room = line.height * 0.2
  const out: Stretch[] = []
  for (let i = 0; i < pieces.length; i++) {
    if (kinds[i] === 'word') continue
    let j = i
    while (j + 1 < pieces.length && kinds[j + 1] !== 'word') j++
    const { left } = pieces[i]!
    const { right } = pieces[j]!
    // A speck or a full stop is not worth a reading, unless the first reading saw a digit in it.
    if (kinds.slice(i, j + 1).includes('digits') || right - left >= line.height * 0.25) {
      const before = i > 0 ? Math.min(room, (left - pieces[i - 1]!.right) / 2) : room
      const after = j + 1 < pieces.length ? Math.min(room, (pieces[j + 1]!.left - right) / 2) : room
      out.push({ left, right, from: Math.max(0, left - before), to: Math.min(line.width, right + after) })
    }
    i = j
  }
  return out
}

/** A piece of ink between two empty columns, and the rows it covers. */
interface Blob extends Span {
  top: number
  bottom: number
}

function blobs(line: RgbaImage, stretch: Span): Blob[] {
  const x0 = Math.floor(stretch.left)
  const x1 = Math.min(line.width, Math.ceil(stretch.right))
  const grey = (x: number, y: number): number => {
    const i = (y * line.width + x) * 4
    return (line.data[i]! + line.data[i + 1]! + line.data[i + 2]!) / 3
  }
  let darkest = 255
  let lightest = 0
  for (let y = 0; y < line.height; y++)
    for (let x = x0; x < x1; x++) {
      const g = grey(x, y)
      if (g < darkest) darkest = g
      if (g > lightest) lightest = g
    }
  const ink = darkest + (lightest - darkest) * 0.45
  const out: Blob[] = []
  let open = false
  for (let x = x0; x < x1; x++) {
    let top = -1
    let bottom = 0
    for (let y = 0; y < line.height; y++)
      if (grey(x, y) < ink) {
        if (top < 0) top = y
        bottom = y + 1
      }
    if (top < 0) {
      open = false
      continue
    }
    const last = out[out.length - 1]
    if (open && last) {
      last.right = x + 1
      last.top = Math.min(last.top, top)
      last.bottom = Math.max(last.bottom, bottom)
    } else out.push({ left: x, right: x + 1, top, bottom })
    open = true
  }
  return out.filter((b) => (b.bottom - b.top) * (b.right - b.left) >= 4)
}

const median = (values: number[]): number => values.sort((a, b) => a - b)[values.length >> 1] ?? 0

/**
 * What is not a digit, told by where it stands, since the recogniser takes it for one or passes over it:
 * - a waw joined to the number ("و109" was read 1099): it starts below the digits' tops and hangs
 *   below their feet, and a 9 does neither. The stretch ends before it.
 * - a comma between two digits ("12،1" was read 121): `withCommas` puts it back.
 */
function shapes(line: RgbaImage, stretch: Stretch): { number: Stretch; withCommas: (chars: readonly PlacedChar[]) => string } {
  const all = blobs(line, stretch)
  const tallest = Math.max(0, ...all.map((b) => b.bottom - b.top))
  const last = all[all.length - 1]
  const digits = all.filter((b) => b !== last && b.bottom - b.top > tallest * 0.6)
  const top = median(digits.map((b) => b.top))
  const foot = median(digits.map((b) => b.bottom))
  const size = foot - top
  let { right, to } = stretch
  if (last && digits.length > 0 && last.top > top + size * 0.15 && last.bottom > foot + size * 0.1 && last.right - last.left > size * 0.3) {
    right = all[all.length - 2]!.right
    to = (right + last.left) / 2
  }
  const inside = all.filter((b) => b.left < right)
  const isComma = (b: Blob, i: number): boolean =>
    i > 0 && b.right < right && b.right - b.left < size * 0.45 && b.top > top + size * 0.5 && b.bottom > foot + size * 0.05 && b.bottom - b.top < size * 0.75
  const commas = digits.length > 1 ? inside.filter(isComma) : []
  const others = inside.filter((b) => !commas.includes(b))
  return {
    number: { ...stretch, right, to },
    withCommas(chars) {
      const out = chars.map((c) => c.char)
      // Its place is only sure when every other piece was read as one digit.
      if (out.filter((c) => DIGIT.test(c)).length !== others.length) return out.join('')
      for (const comma of commas) {
        const before = others.filter((b) => b.left < comma.left).length
        if (before === 0 || before === others.length) continue
        let seen = 0
        const at = out.findIndex((c) => DIGIT.test(c) && seen++ === before)
        // Unless a mark was read there.
        if (at > 0 && DIGIT.test(out[at - 1]!)) out.splice(at, 0, '،')
      }
      return out.join('')
    }
  }
}

/** Whether `longer` is `shorter` with something added: a digit or a mark that was passed over. */
function addsTo(shorter: string, longer: string): boolean {
  let i = 0
  for (const c of longer) if (c === shorter[i]) i++
  return i === shorter.length
}

/**
 * `first`, the Arabic recogniser's reading of `line`, with its numbers read again on their own and
 * the words beside them without the numbers. The same reading when no number is found.
 */
export async function readNumbersAgain(engine: OcrEngine, line: RgbaImage, first: Reading): Promise<Reading> {
  const cut = (from: number, to: number): RgbaImage => cropImage(line, from, 0, to - from, line.height)
  const near = line.height * 0.12
  const found: Array<Stretch & { text: string }> = []
  for (const stretch of numberStretches(line, first.chars)) {
    const { number, withCommas } = shapes(line, stretch)
    if (number.right <= number.left) continue
    const picture = cut(number.from, number.to)
    let again = await engine.read(picture, 'arabic')
    const read = textOf(again.chars)
    if (DIGIT.test(read) && count(read, WESTERN) * 2 <= count(read, DIGIT)) {
      const wide = await engine.read(picture, 'arabic', WIDE)
      if (wide.confidence > again.confidence) again = wide
    }
    let text = withCommas(again.chars).trim()
    let sure = again.confidence >= SURE
    const seen = first.chars.filter((c) => c.x >= number.left - near && c.x <= number.right + near)
    const marks = textOf(seen.filter((c) => !LETTER.test(c.char) && c.char !== ' '))
    // Arabic-Indic digits the first reading saw stay, unless the second only adds to them: beside
    // words it reads them better than Western ones, and alone it may take a comma for a ٠.
    if (INDIC.test(marks) && !WESTERN.test(marks) && !WESTERN.test(text) && !addsTo(marks, text.replace(/\s/g, ''))) {
      text = marks
      sure = true
    }
    const digits = count(text, DIGIT)
    if (!sure || digits === 0 || count(text, LETTER) > digits) continue
    // One Arabic-Indic digit where the first reading saw none is more likely a letter (ا and ١, ه and ٥).
    if (digits < 2 && !WESTERN.test(text) && !seen.some((c) => DIGIT.test(c.char))) continue
    found.push({ ...number, text })
  }
  if (found.length === 0) return first
  const parts: string[] = []
  let from = 0
  for (const number of [...found, null]) {
    const to = number ? number.from : line.width
    if (to - from > line.height * 0.25) parts.push(textOf((await engine.read(cut(from, to), 'arabic')).chars))
    if (number) {
      parts.push(number.text)
      from = number.to
    }
  }
  return { ...first, text: visualToLogical(parts.join(' ')) }
}
