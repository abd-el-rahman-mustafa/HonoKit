import { lettersNear, meet, touch, type Box, type Letter } from './letters'
import type { PdfDoc } from './mupdf'
import { pagePictures } from './pictures'
import { safeRedact } from './saferedact'

/**
 * Which letters go with a redaction mark, and taking exactly those off the page.
 *
 * MuPDF removes a letter when a mark reaches into its font's box by more than a tenth (measured on
 * 1.28.1: the box less 10 % on each side), whatever the letter draws. A mark on one word of 14 pt
 * text set on 17 pt so took the words above and below it out of the file, though nothing of them
 * was under the black box. Here a letter goes when the mark covers its middle or its ink; one the
 * mark only brushes at the edge (by its padding, or because of the boxes) stays.
 */

/** A mark may reach this far into a letter's ink from outside, of the ink's and of the font box's height. */
const BRUSH_INK = 0.2
const BRUSH_BOX = 0.1

const area = (b: Box): number => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1])
const heightOf = (l: Letter): number => (l.up === 'x' ? l.box[2] - l.box[0] : l.box[3] - l.box[1])
export const centreInside = (l: Letter, m: Box): boolean => {
  const x = (l.box[0] + l.box[2]) / 2
  const y = (l.box[1] + l.box[3]) / 2
  return x >= m[0] && x <= m[2] && y >= m[1] && y <= m[3]
}

/** Whether mark `m` only brushes the letter: it comes in from outside on one side, and not far. */
function brushes(l: Letter, m: Box): boolean {
  const o = meet(l.ink, m)
  const most = heightOf(l) * BRUSH_BOX
  return [0, 1].some((k) => {
    const deep = o[k + 2]! - o[k]!
    const fromOutside = m[k]! <= l.ink[k]! || m[k + 2]! >= l.ink[k + 2]!
    return fromOutside && deep <= most && deep < (l.ink[k + 2]! - l.ink[k]!) * BRUSH_INK
  })
}

/** How much of the letter's ink the marks cover, 0 to 1. */
function covered(l: Letter, marks: Box[]): number {
  const whole = area(l.ink)
  return whole > 0 ? Math.min(1, marks.reduce((n, m) => n + (touch(l.ink, m) ? area(meet(l.ink, m)) : 0), 0) / whole) : 0
}

/** Whether a letter must leave the file with these marks. */
export function mustGo(l: Letter, marks: Box[]): boolean {
  if (marks.some((m) => centreInside(l, m))) return true
  if (/^\s$/.test(l.c)) return false
  const on = marks.filter((m) => touch(l.ink, m))
  return on.some((m) => !brushes(l, m)) || covered(l, on) >= BRUSH_INK
}

/** The part of a letter's box MuPDF goes by: a mark that reaches into it takes the letter. */
function core(l: Letter): Box {
  const dx = (l.box[2] - l.box[0]) * 0.1
  const dy = (l.box[3] - l.box[1]) * 0.1
  return [l.box[0] + dx, l.box[1] + dy, l.box[2] - dx, l.box[3] - dy]
}

const EPS = 0.02
const grown = (b: Box, by: number): Box => [b[0] - by, b[1] - by, b[2] + by, b[3] + by]

/** `box` without `hole`, as up to four rectangles. */
function without(box: Box, hole: Box): Box[] {
  if (!touch(box, hole)) return [box]
  const h = meet(box, hole)
  const parts: Box[] = [
    [box[0], box[1], box[2], h[1]],
    [box[0], h[3], box[2], box[3]],
    [box[0], h[1], h[0], h[3]],
    [h[2], h[1], box[2], h[3]]
  ]
  return parts.filter((p) => p[2] - p[0] > EPS && p[3] - p[1] > EPS)
}

/** The boxes of letters that stay, those next to each other on a line as one. */
function joined(letters: Letter[]): Box[] {
  const out: Box[] = []
  let last: { box: Box; letter: Letter } | null = null
  for (const letter of letters) {
    const box = grown(core(letter), EPS)
    const near = heightOf(letter)
    if (last && last.letter.line === letter.line && touch(grown(last.box, near / 2), box)) {
      last.box[0] = Math.min(last.box[0], box[0])
      last.box[1] = Math.min(last.box[1], box[1])
      last.box[2] = Math.max(last.box[2], box[2])
      last.box[3] = Math.max(last.box[3], box[3])
      last.letter = letter
      continue
    }
    last = { box, letter }
    out.push(box)
  }
  return out
}

const apart = (a: Letter, b: Letter): number => Math.hypot(a.at[0] - b.at[0], a.at[1] - b.at[1])

/**
 * Letters that went although a mark covers less than half of them: the person is told about these.
 * MuPDF's rewrite of a page can shift what stays by a few points: a letter found a little further
 * along has moved, not gone.
 */
export function partlyMarked(before: Letter[], after: Letter[], marks: Box[]): Letter[] {
  const free = new Set(after)
  const found = (l: Letter, within: number): boolean => {
    let best: Letter | null = null
    for (const a of free) if (a.c === l.c && apart(a, l) < within && (!best || apart(a, l) < apart(best, l))) best = a
    if (best) free.delete(best)
    return !!best
  }
  const missing = before.filter((l) => !/^\s$/.test(l.c) && !found(l, 0.5))
  return missing.filter((l) => {
    if (marks.some((m) => centreInside(l, m)) || covered(l, marks) >= 0.5) return false
    return mustGo(l, marks) || !found(l, heightOf(l) / 2)
  })
}

/**
 * Takes the text under `marks` off a page, and only that; false when the marks themselves say it
 * exactly, and the ordinary removal does (nothing was changed). Where a letter that stays lies in a
 * mark's reach, the removal goes round it. A letter that cannot be told apart from one that goes
 * (printed over it) goes too: the marks come first. `steady` readies the page for each removal.
 */
export function removeMarkedText(doc: PdfDoc, pageIndex: number, marks: Box[], letters: Letter[], steady: () => void): boolean {
  let now = letters
  for (let round = 0; round < 3; round++) {
    const boxes = removalBoxes(now, marks)
    if (!boxes && round === 0) return false
    safeRedact(doc, pageIndex, boxes ?? marks)
    steady()
    // The rewrite can shift what stays, and so bring a letter under a mark: that one goes as well.
    now = lettersNear(doc, pageIndex, marks)
    if (!now.some((l) => !/^\s$/.test(l.c) && mustGo(l, marks))) return true
  }
  // Still something there: the whole marks, at the neighbours' cost.
  safeRedact(doc, pageIndex, [...marks, ...now.filter((l) => mustGo(l, marks)).map(core)])
  steady()
  return true
}

/** The boxes to remove so that exactly the letters that must go do; null when the marks do that. */
function removalBoxes(letters: Letter[], marks: Box[]): Box[] | null {
  const go = letters.filter((l) => mustGo(l, marks))
  const stay = letters.filter((l) => !go.includes(l))
  const reached = stay.filter((l) => marks.some((m) => touch(grown(core(l), EPS), m)))
  const takes = (boxes: Box[], l: Letter): boolean => boxes.some((b) => touch(b, grown(core(l), -EPS)))
  if (!reached.length && go.every((l) => takes(marks, l))) return null
  const holes = joined(reached)
  const boxes = marks.flatMap((m) => holes.reduce<Box[]>((parts, h) => parts.flatMap((p) => without(p, h)), [m]))
  // A letter those miss gets a box of its own: inside its mark if it can be, and clear of what stays.
  const around = stay.map((l) => grown(core(l), EPS))
  const own: Box[] = []
  for (const l of go) {
    if (takes(boxes, l)) continue
    const c = core(l)
    const tries = [...marks.filter((m) => touch(m, c)).map((m) => meet(m, c)), c]
    let spot: Box | undefined
    for (const t of tries) {
      const free = around.reduce<Box[]>((parts, h) => parts.flatMap((p) => without(p, h)), [t]).filter((p) => p[2] - p[0] > 4 * EPS && p[3] - p[1] > 4 * EPS)
      spot = free.sort((a, b) => area(b) - area(a))[0]
      if (spot) break
    }
    own.push(spot ?? c)
  }
  return [...boxes, ...own]
}

/**
 * A mark on text drawn as tight as its letters: the font's box around them reaches into the lines
 * above and below, and the room round a mark into the letters beside it. Left as it is over a picture (a scan's letters are in the picture, not where the
 * text layer has them) and for text that is not drawn or is slanted.
 */
export function fittedMarks(doc: PdfDoc, pageIndex: number, boxes: Box[]): Box[] {
  const letters = lettersNear(doc, pageIndex, boxes)
  const pictures = pagePictures(doc, pageIndex).map((p) => p.box)
  return boxes.map((box) => {
    if (pictures.some((p) => touch(p, box))) return box
    // The line the mark is on: the one nearest its middle, where very close lines share it.
    const lines = new Map<number, Letter[]>()
    for (const l of letters) if (centreInside(l, box) && !/^\s$/.test(l.c)) lines.set(l.line, [...(lines.get(l.line) ?? []), l])
    const away = (l: Letter): number => (l.up === 'x' ? Math.abs((l.box[0] + l.box[2] - box[0] - box[2]) / 2) : Math.abs((l.box[1] + l.box[3] - box[1] - box[3]) / 2))
    const mine = [...lines.values()].sort((a, b) => away(a[0]!) - away(b[0]!))[0]
    if (!mine || mine.some((l) => !l.drawn || l.up === null || l.up !== mine[0]!.up)) return box
    const k = mine[0]!.up === 'x' ? 0 : 1
    const out: Box = [...box]
    // Every mark gets half a point of room (markForRedaction); round the ink itself a tenth is enough.
    out[k] = Math.min(...mine.map((l) => l.ink[k]!)) + 0.4
    out[k + 2] = Math.max(...mine.map((l) => l.ink[k + 2]!)) - 0.4
    // Sideways that half point ends at the letter beside the mark (the comma after a name).
    const j = 1 - k
    const beside = letters.filter((l) => !centreInside(l, box) && !/^\s$/.test(l.c) && l.ink[k]! < out[k + 2]! && l.ink[k + 2]! > out[k]!)
    const middle = (l: Letter): number => (l.box[j]! + l.box[j + 2]!) / 2
    const low = beside.filter((l) => middle(l) < box[j]!).map((l) => l.ink[j + 2]!)
    const high = beside.filter((l) => middle(l) > box[j + 2]!).map((l) => l.ink[j]!)
    out[j] = Math.min(Math.max(box[j]! - 0.5, ...low), ...mine.map((l) => l.ink[j]!)) + 0.5
    out[j + 2] = Math.max(Math.min(box[j + 2]! + 0.5, ...high), ...mine.map((l) => l.ink[j + 2]!)) - 0.5
    return out
  })
}
