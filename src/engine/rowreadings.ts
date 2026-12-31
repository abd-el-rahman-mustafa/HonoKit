import { isLevel, type Glyph, type TextLine, type TextRun } from './text'

/**
 * A row of a page as the eye reads it, for Search & Redact (docs/decisions.md §157). A line of Arabic
 * with numbers in it can come out of a PDF in pieces, or with its words out of order: files made by
 * office programs gave an ID number as "784", "-", "1990" …, and "5 أكتوبر 2026" with the year
 * first. A search that reads only the lines as extracted misses them. So the words of each row are
 * taken by where they stand: left to right, right to left, and right to left with the
 * groups of a number the other way round too (Arabic digits with dashes are drawn so).
 */
export function rowReadings(lines: TextLine[]): Array<{ line: number; readings: TextRun[] }> {
  return rowsOf(lines).flatMap((row) => {
    const pieces = row.map((i) => lines[i]!)
    const text = pieces.map((l) => l.text).join('')
    if (!RTL.test(text) && !(row.length > 1 && /[\d٠-٩۰-۹]/.test(text))) return []
    const words = wordsOf(pieces)
    const rightToLeft = [...words].reverse()
    return [{ line: Math.min(...row), readings: [words, rightToLeft, rightToLeft.map(turned)].map(asRun) }]
  })
}

/** Letters and marks written right to left; digits are not. */
const RTL = /[\u0590-\u065f\u066a-\u06ef\u06fa-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/

interface Word {
  glyphs: Glyph[]
  rtl: boolean
  /** Whether there is room between it and the word on its left. */
  gap: boolean
}

/** Lines that stand side by side at one height with no more than a word's space between them, by their place in `lines`. */
function rowsOf(lines: TextLine[]): number[][] {
  const order = lines.map((_l, i) => i).filter((i) => lines[i]!.glyphs.length && isLevel(lines[i]!))
  order.sort((a, b) => lines[a]!.box[0] - lines[b]!.box[0])
  const rows: number[][] = []
  for (const i of order) {
    const box = lines[i]!.box
    const height = box[3] - box[1]
    const row = rows.find((r) => {
      const last = lines[r[r.length - 1]!]!.box
      const least = Math.min(height, last[3] - last[1])
      const shared = Math.min(box[3], last[3]) - Math.max(box[1], last[1])
      return shared > least * 0.6 && box[0] - last[2] < least && box[0] - last[2] > -least
    })
    if (row) row.push(i)
    else rows.push([i])
  }
  return rows
}

/** The words of a row from left to right, the letters of each in the order they are read. */
function wordsOf(pieces: TextLine[]): Word[] {
  const glyphs = pieces.flatMap((l) => l.glyphs).map((g, at) => ({ g, at, x: (g.box[0] + g.box[2]) / 2 }))
  glyphs.sort((a, b) => a.x - b.x || a.at - b.at)
  const words: Array<{ glyphs: typeof glyphs; rtl: boolean; gap: boolean }> = []
  let gap = false
  let end = -Infinity
  for (const one of glyphs) {
    if (/\s/.test(one.g.c)) {
      gap = true
      continue
    }
    const rtl = RTL.test(one.g.c)
    if (one.g.box[0] - end > (one.g.box[3] - one.g.box[1]) * 0.2) gap = true
    const last = words[words.length - 1]
    if (last && !gap && last.rtl === rtl) last.glyphs.push(one)
    else words.push({ glyphs: [one], rtl, gap })
    gap = false
    end = Math.max(end, one.g.box[2])
  }
  // Letters of one ligature stand at one place: they keep the order they came in.
  return words.map((w) => ({ rtl: w.rtl, gap: w.gap, glyphs: (w.rtl ? [...w.glyphs].sort((a, b) => b.x - a.x || a.at - b.at) : w.glyphs).map((o) => o.g) }))
}

/** A number with its groups in the opposite order; any other word as it is. */
function turned(word: Word): Word {
  if (word.rtl) return word
  const groups: Glyph[][] = [[]]
  for (const g of word.glyphs) {
    const last = groups[groups.length - 1]!
    const digit = /[\p{L}\p{N}]/u.test(g.c)
    if (last.length && digit !== /[\p{L}\p{N}]/u.test(last[0]!.c)) groups.push([g])
    else last.push(g)
  }
  return { ...word, glyphs: groups.reverse().flat() }
}

function asRun(words: Word[]): TextRun {
  const glyphs: Glyph[] = []
  const units: string[] = []
  const where: TextRun['where'] = []
  words.forEach((w, i) => {
    // The room between two words is noted on the one to the right.
    const before = words[i - 1]
    const right = before && (before.glyphs[0]!.box[0] > w.glyphs[0]!.box[0] ? before : w)
    if (right?.gap) {
      units.push(' ')
      where.push(null)
    }
    for (const g of w.glyphs) {
      units.push(g.c)
      where.push([0, glyphs.length])
      glyphs.push(g)
    }
  })
  const boxes = glyphs.map((g) => g.box)
  const box: TextLine['box'] = [Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])), Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3]))]
  return { lines: [{ glyphs, text: units.join(''), box }], units, where }
}
