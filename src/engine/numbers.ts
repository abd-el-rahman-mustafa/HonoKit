/**
 * Numbers in a line of text, in the order a person reads them on the page.
 *
 * MuPDF takes Arabic-Indic digits for right-to-left letters, so a number drawn as it should be
 * ("٢٠٢٦") comes back reversed ("٦٢٠٢"), and the groups of a phone number can come back with a word
 * between them. Here a number's digits are put in order from their places on the page: every group
 * of digits reads left to right, whatever order the file or MuPDF gives.
 *
 * Which group comes first is not always certain. Text laid out by the bidi algorithm shows groups
 * parted by spaces or hyphens from right to left ("٠٥٠ ١٢٣ ٤٥٦٧" stands as "٤٥٦٧ ١٢٣ ٠٥٠"), other
 * programs place them left to right. The text takes the likelier order; a search also tries the
 * others (`ltr`, `rtl`), where Western digits in right-to-left lines are included: their groups are
 * displaced in the same way.
 */

export interface PlacedGlyph {
  c: string
  width: number
  box: [number, number, number, number]
}

export interface NumberOrders<G> {
  /** The glyphs with every Arabic-Indic number as it reads on the page. */
  glyphs: G[]
  /** The same with every number's groups from left to right, when that is different. */
  ltr?: G[]
  /** The same with every number's groups from right to left, when that is different. */
  rtl?: G[]
}

const INDIC = /[٠-٩۰-۹]/
const ARABIC_INDIC = /[٠-٩]/
const DIGIT = /[0-9٠-٩۰-۹]/
/** Marks inside one number: it reads left to right across them ("٢٢/١٢/٢٠٢٦", "١٬٢٥٠٫٧٥", "١٠:٣٠"). */
const INNER = /[.,:/٫٬،]/
/** Marks between the groups of a longer number, with or without spaces around them. */
const HYPHEN = /[-‐‑‒–−]/
const PERCENT = /[%٪]/
const RTL_LETTER = /[\p{Script=Arabic}\p{Script=Hebrew}]/u
const LETTER = /\p{L}/u
const WORD = /[\p{L}\p{N}]/u
/** How a phone number or an Emirates ID starts: tells which end of a grouped number is its start. */
const OPENS = /^(?:\+|0\d|784$)/

const western = (s: string): string => s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))

interface Place {
  /** Index in the line's glyphs. */
  i: number
  c: string
  /** Its two ends along the line, and its middle across it. */
  from: number
  to: number
  across: number
  height: number
}

/** A number on the page: its groups and what parts them, left to right. */
interface NumberRun {
  groups: Place[][]
  gaps: Place[][]
}

const isDigit = (p: Place): boolean => DIGIT.test(p.c)

/** Each glyph's place along the line's direction (`dir`: which way its text runs on the page). */
function places<G extends PlacedGlyph>(glyphs: G[], [dx, dy]: [number, number]): Place[] {
  return glyphs.map((g, i) => {
    const [x0, y0, x1, y1] = g.box
    const along = ((x0 + x1) / 2) * dx + ((y0 + y1) / 2) * dy
    const half = (Math.abs((x1 - x0) * dx) + Math.abs((y1 - y0) * dy)) / 2
    return { i, c: g.c, from: along - half, to: along + half, across: ((y0 + y1) / 2) * dx - ((x0 + x1) / 2) * dy, height: Math.abs((x1 - x0) * dy) + Math.abs((y1 - y0) * dx) }
  })
}

/** The numbers of a line, from its glyphs left to right as shown. */
function numberRuns(shown: Place[]): NumberRun[] {
  const runs: NumberRun[] = []
  let run: NumberRun | null = null
  let last: Place | null = null
  let between: Place[] = []
  for (const p of shown) {
    if (!isDigit(p)) {
      if (run && (/\s/.test(p.c) || INNER.test(p.c) || HYPHEN.test(p.c))) between.push(p)
      else run = null
      continue
    }
    // A digit drawn over another (bold made by drawing twice) is no digit of its own.
    if (run && last && p.from < last.to - Math.min(p.to - p.from, last.to - last.from) * 0.5) continue
    const gap = last ? p.from - last.to : 0
    const level = !!last && Math.abs(p.across - last.across) < last.height * 0.3
    const group: Place[] | undefined = run?.groups[run.groups.length - 1]
    const marks = between.filter((b) => !/\s/.test(b.c))
    if (run && group && level && marks.length === between.length && marks.length <= 1 && marks.every((m) => INNER.test(m.c)) && gap < p.height * 0.5) group.push(...between, p)
    else if (run && level && between.length > 0 && marks.length <= 1 && marks.every((m) => HYPHEN.test(m.c)) && gap < p.height * 1.2) {
      run.gaps.push(between)
      run.groups.push([p])
    } else {
      run = { groups: [[p]], gaps: [] }
      runs.push(run)
    }
    last = p
    between = []
  }
  return runs
}

/** A plus or percent sign against the end of a number belongs to it: "+" is read first, "%" last. */
function takeSigns(runs: NumberRun[], shown: Place[]): void {
  const at = new Map(shown.map((p, k) => [p, k]))
  const taken = new Set<Place>()
  for (const { groups } of runs) {
    const ends: Array<[Place[], Place, number]> = [
      [groups[0]!, groups[0]![0]!, -1],
      [groups[groups.length - 1]!, groups[groups.length - 1]!.slice(-1)[0]!, 1]
    ]
    for (const [group, digit, side] of ends) {
      const sign = shown[at.get(digit)! + side]
      const beyond = shown[at.get(digit)! + side * 2]
      if (!sign || taken.has(sign) || (sign.c !== '+' && !PERCENT.test(sign.c))) continue
      // Against this number, and not between two ("٢+٣").
      if ((side < 0 ? digit.from - sign.to : sign.from - digit.to) > digit.height * 0.2 || (beyond && isDigit(beyond))) continue
      taken.add(sign)
      if (sign.c === '+') group.unshift(sign)
      else group.push(sign)
    }
  }
}

/** Whether a number's groups are likelier read from the right: by how it starts, else as the bidi algorithm sets them. */
function fromRight({ groups }: NumberRun, rtlLine: boolean): boolean {
  // Digits set apart for effect ("٢ ٠ ٢ ٦") are one number, not many.
  if (groups.length > 3 && groups.flat().length < groups.length * 2) return false
  const text = (g: Place[]): string => western(g.map((p) => p.c).join(''))
  const left = OPENS.test(text(groups[0]!))
  const right = OPENS.test(text(groups[groups.length - 1]!))
  if (left !== right) return right
  return rtlLine || groups.some((g) => g.some((p) => ARABIC_INDIC.test(p.c)))
}

/** The line with these numbers in order, each where its first glyph was, and parted from words it does not touch. */
function arranged<G extends PlacedGlyph>(glyphs: G[], all: Place[], runs: NumberRun[], right: (run: NumberRun) => boolean): G[] {
  const starts = new Map<number, Place[]>()
  const moved = new Set<number>()
  for (const run of runs) {
    const order: Place[] = []
    const n = run.groups.length
    for (let k = 0; k < n; k++) {
      if (right(run)) {
        if (k > 0) order.push(...[...run.gaps[n - 1 - k]!].reverse())
        order.push(...run.groups[n - 1 - k]!)
      } else {
        if (k > 0) order.push(...run.gaps[k - 1]!)
        order.push(...run.groups[k]!)
      }
    }
    for (const p of order) moved.add(p.i)
    starts.set(Math.min(...order.map((p) => p.i)), order)
  }
  const out: G[] = []
  /** The number just written, or null after any other glyph. */
  let number: Place[] | null = null
  let before: Place | null = null
  const space = (p: Place): G => ({ ...glyphs[p.i]!, c: ' ', width: 0 })
  const apart = (run: Place[], other: Place): boolean => {
    const from = Math.min(...run.map((p) => p.from))
    const to = Math.max(...run.map((p) => p.to))
    return WORD.test(other.c) && Math.max(other.from - to, from - other.to) > other.height * 0.12
  }
  glyphs.forEach((g, i) => {
    const run = starts.get(i)
    if (run) {
      if (before && apart(run, before)) out.push(space(run[0]!))
      out.push(...run.map((p) => glyphs[p.i]!))
      number = run
      before = run[run.length - 1]!
      return
    }
    if (moved.has(i)) return
    if (number && apart(number, all[i]!)) out.push(space(number[number.length - 1]!))
    out.push(g)
    number = null
    before = all[i]!
  })
  return out
}

const same = <G>(a: G[], b: G[]): boolean => a.length === b.length && a.every((g, i) => g === b[i])

/** A line's glyphs (in MuPDF's order, ligatures repaired) with its numbers in reading order. */
export function numberOrders<G extends PlacedGlyph>(glyphs: G[], dir: [number, number] = [1, 0]): NumberOrders<G> {
  const indic = glyphs.some((g) => INDIC.test(g.c))
  if (!indic && !glyphs.some((g) => DIGIT.test(g.c))) return { glyphs }
  const rtlLine = glyphs.some((g) => LETTER.test(g.c) && RTL_LETTER.test(g.c))
  if (!indic && !rtlLine) return { glyphs }
  const all = places(glyphs, dir)
  // Vowel marks and a ligature's further letters have no width and part nothing.
  const shown = all.filter((p) => p.to - p.from >= 0.01).sort((a, b) => a.from + a.to - b.from - b.to || a.i - b.i)
  const runs = numberRuns(shown)
  takeSigns(runs, shown)
  const read = arranged(glyphs, all, runs.filter((r) => r.groups.some((g) => g.some((p) => INDIC.test(p.c)))), (r) => fromRight(r, rtlLine))
  const ltr = arranged(glyphs, all, runs, () => false)
  const rtl = arranged(glyphs, all, runs, () => true)
  const chars = (l: G[]): string => l.map((g) => g.c).join('')
  const text = chars(read)
  return { glyphs: same(read, glyphs) ? glyphs : read, ...(chars(ltr) !== text ? { ltr } : {}), ...(chars(rtl) !== text ? { rtl } : {}) }
}
