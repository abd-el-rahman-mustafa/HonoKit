import { PDFDocument, rgb } from 'pdf-lib'
import { BRAND } from '@shared/brand'
import { explicitLeading } from './contentfix'
import { PdfError } from './errors'
import { dropXfa, removeFieldsOf } from './forms'
import { ownFormResources } from './formresources'
import { dropHiddenCopies } from './hiddencopies'
import { removeThreads } from './markup'
import { dropUsageRights, free, isSigned, mupdf, openPdf, saveBytes, type PdfDoc } from './mupdf'
import { drawLine, FontSet, measureLine, pageFrame, placeOverlay } from './stamp'
import { pagePictures } from './pictures'
import { countLetters, extractLines, foldQuery, HAS_TEXT, matchRun, matchUnits, runBoxes, textRuns, typedMarks, UNMAPPED, unreadable, westernDigits, type Glyph, type RunMatch, type TextLine } from './text'
import { drawnResources, dropThumbnails, dropUnused, unlinkRemoved } from './redactresources'
import { clearReplacementText } from './replacementtext'
import { liftStencils } from './stencils'
import { lettersNear, type Letter } from './letters'
import { cutClips } from './redactclips'
import { rowReadings } from './rowreadings'
import { centreInside, fittedMarks, mustGo, partlyMarked, removeMarkedText } from './redacttext'
import { dropRemovedAnnotRefs } from './structtext'

/**
 * Redaction, as Acrobat's (docs/decisions.md §46): mark what must go — areas, text, or
 * what a search or a pattern finds — as Redact annotations the person can review, then
 * apply them all. Applying removes the text, the pictures' pixels and the drawings under
 * every mark for good (MuPDF's redaction), paints the boxes (black by default, optionally
 * with a label such as "REDACTED"), can remove hidden information, and then checks its own
 * work: no character may be left under any mark.
 */

type Box = [number, number, number, number]

export interface RedactHit {
  page: number
  boxes: Box[]
  text: string
  /** A few words around the hit, for the results list. */
  context: string
}

export type RedactPattern = 'email' | 'phone' | 'emiratesId' | 'iban' | 'card' | 'date' | 'ip'

/** The months by name, in English and Arabic (as used in the Gulf and Egypt, and in the Levant), as lines are folded for patterns. */
const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|' +
  'يناير|فبراير|مارس|[أا]بريل|مايو|يوني[وه]|يولي[وه]|[أا]غسطس|سبتمبر|[أا]كتوبر|نوفمبر|ديسمبر|' +
  'كانون (?:الثاني|ال[أا]ول)|شباط|[آا]ذار|نيسان|[أا]يار|حزيران|تموز|[آا]ب|[أا]يلول|تشرين (?:الثاني|ال[أا]ول))'
const DAY = '(?:0?[1-9]|[12]\\d|3[01])'
/** What says that the digits after it are a phone number, however they are grouped. */
const PHONE_LABEL = '(?:\\b(?:tele?(?:phone)?|phone|mob(?:ile)?|fax|whatsapp|ph)\\b|هاتف|تلفون|تليفون|جوال|موبايل|محمول|فاكس|واتساب|واتس)'

const PATTERNS: Record<RedactPattern, RegExp> = {
  // The name may hold an apostrophe (o'brien, typeset or not) but not start with one, so a quote
  // before the address stays outside and no part of the name stays readable.
  email: /[\p{L}\p{N}._%+-][\p{L}\p{N}._%+'’-]*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu,
  // UAE numbers (+971 / 00971 / 0 then 5x or a landline code), and other international numbers
  // (+ or 00, groups split by spaces, dashes or dots), taken whole so no part stays readable.
  // A phone number is a whole run of digit groups: one reached through a separator from a digit
  // before it (the tail of a social security number, a card, a reference) is not one, nor is the
  // head of a run that goes on past it; otherwise the start of the longer number stayed readable.
  // The area code may stand in brackets or before a slash; 800 and 600 numbers have none; and after
  // a word such as "Tel" any run of digits is one, so a reference number is not taken for a phone.
  phone: new RegExp(
    '(?<!\\d[\\s./-]?)(?:' +
      '(?:(?:\\+|\\b00)971\\s?[./-]?\\s?(?:\\(0\\)\\s?)?|\\(?\\b0)(?:5\\d|[2-9])\\)?\\s?[./-]?\\s?\\d{3}[\\s.-]?\\d{4}\\b|' +
      '(?:\\+|\\b00)\\d{1,3}[\\s./-]?\\(?\\d{1,4}\\)?(?:[\\s./-]?\\d{2,4}){2,5}|' +
      '\\b[68]00[\\s-]?\\d{2,3}[\\s-]?\\d{3,4}\\b|' +
      `(?<=${PHONE_LABEL}[^\\d\\n]{0,8})\\(?\\d(?:[\\s./()-]{0,2}\\d){6,14}` +
      ')(?![\\s.-]?\\d)',
    'g'
  ),
  emiratesId: /\b784[\s-]?\d{4}[\s-]?\d{7}[\s-]?\d\b/g,
  // Case-insensitive because lines are matched folded; the checksum keeps it from matching words.
  iban: /\b[a-z]{2}\d{2}(?:\s?[a-z0-9]{4}){2,7}(?:\s?[a-z0-9]{1,4})?\b/gi,
  // A whole run of digit groups; cardEnd finds the card in it.
  card: /\b\d(?:[\s-]?\d)*\b/g,
  date: new RegExp(
    // Not \b, which knows no Arabic letters: a date may start with the month.
    '(?<!\\w)(?:\\d{1,2}[/.-]\\d{1,2}[/.-](?:\\d{4}|\\d{2})|\\d{4}-\\d{2}-\\d{2}|\\d{4}[/.-](?:0?[1-9]|1[0-2])[/.-]' + `${DAY}|` +
      `${DAY}(?:st|nd|rd|th)?[\\s-]?(?:of |من |شهر |من شهر )?${MONTH}[.,،]?[\\s-]?(?:عام |سنة )?\\d{4}|` +
      `${MONTH}\\.? ${DAY}(?:st|nd|rd|th)?,? \\d{4})(?!\\w)`,
    'g'
  ),
  // A whole run of the characters an address is written with; ipRanges finds the addresses in it.
  ip: /[a-z0-9.:]+/g
}

const OCTET = '(?:25[0-5]|2[0-4]\\d|[01]?\\d?\\d)'
const IPV4 = `${OCTET}(?:\\.${OCTET}){3}`
/** Not inside a longer token (v1.2.3.4) or a longer run of numbers (1.2.3.4.5). */
const IPV4_ALONE = new RegExp(`(?<![a-z0-9]|\\d\\.)${IPV4}(?![a-z0-9]|\\.\\d)`, 'g')
const IPV4_TAIL = new RegExp(`:${IPV4}$`)
/** Words before the address and against it: "ipv6:2001:db8::1". One of hex digits alone could be a group. */
const IP_LABEL = /^(?:[a-f0-9.]*[g-z][a-z0-9.]*:(?!:))+/

/** An IPv6 address: eight groups, or fewer with one "::"; the last two may be written as an IPv4 address. */
function isIpv6(text: string): boolean {
  // "::" alone is no one's address.
  if (text === '::') return false
  const parts = text.replace(IPV4_TAIL, ':0:0').split('::')
  const groups = parts.flatMap((p) => (p ? p.split(':') : []))
  return groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)) && (parts.length === 1 ? groups.length === 8 : parts.length === 2 && groups.length < 8)
}

/** The IP addresses in a run of letters, digits, dots and colons, as start and length. A port after one stays out. */
function ipRanges(run: string): Range[] {
  const start = IP_LABEL.exec(run)?.[0].length ?? 0
  // A full stop or a colon after the address is punctuation.
  const text = run.slice(start).replace(/\.+$/, '').replace(/([^:]):$/, '$1')
  if (isIpv6(text)) return [[start, text.length]]
  return [...run.matchAll(IPV4_ALONE)].map((m) => [m.index!, m[0].length])
}

/** Card numbers must pass the Luhn check, or every long number would be marked. */
function luhn(digits: string): boolean {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i])
    if (i % 2 === 1) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return digits.length >= 13 && sum % 10 === 0
}

/**
 * Where the card number in a run of digit groups ends, or -1. The run may carry a trailing number
 * (an expiry, a year, a CVV), so the whole run is tried, then each shorter one ending at a group
 * boundary, longest first. At most four digits are dropped, so a longer number (an IBAN's digits)
 * does not match on a card-shaped start.
 */
function cardEnd(run: string): number {
  const total = run.replace(/\D/g, '').length
  for (let e = run.length; e > 0; e--) {
    if (!/\d/.test(run[e - 1]!) || (e < run.length && /\d/.test(run[e]!))) continue
    const digits = run.slice(0, e).replace(/\D/g, '')
    if (total - digits.length > 4) break
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return e
  }
  return -1
}

/** The IBAN check (ISO 13616): the number, rearranged and read in base 36, leaves 1 when divided by 97. */
function ibanValid(text: string): boolean {
  const s = text.replace(/\s/g, '').toUpperCase()
  if (s.length < 15 || s.length > 34) return false
  let rest = 0
  for (const c of s.slice(4) + s.slice(0, 4)) {
    const v = parseInt(c, 36)
    rest = (v > 9 ? rest * 100 + v : rest * 10 + v) % 97
  }
  return rest === 1
}

/** Direction marks and joiners that show nothing and Find does not fold: a name with one inside is still the name. */
function invisible(c: string): boolean {
  const n = c.codePointAt(0) ?? 0
  return n === 0x061c || (n >= 0x200b && n <= 0x200d) || n === 0xfeff || n === 0x200e || n === 0x200f || (n >= 0x202a && n <= 0x202e) || (n >= 0x2060 && n <= 0x2064) || (n >= 0x2066 && n <= 0x2069)
}

/** A character as words are compared here, before Find's own folding: any digits, no invisible marks. */
const plain = (s: string): string => westernDigits([...s].filter((c) => !invisible(c)).join(''))

/** What goes on a word when "Whole words" is on. Looser than Find's (an underscore ends a word): finding more is the safe side. */
const WORD_CHAR = /[\p{L}\p{N}]/u

type Range = [number, number]

/** Matches that share characters as one: "ana" in "banana" is one mark over "anana". */
function merged(ranges: Range[]): Range[] {
  const out: Range[] = []
  for (const [a, b] of ranges) {
    const last = out[out.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

/** A page's lines folded for the patterns alone: digits as Western, vowel marks out, spaces as one. */
function foldForPatterns(units: string[]): { folded: string; map: number[] } {
  // Turkish İ and ı fold to i one for one (toLowerCase makes İ two characters).
  const fold = (s: string): string => typedMarks(plain(s.replace(/\u00ad/g, ''))).replace(/[ً-ٰٟـ]/g, '').replace(/[İı]/g, 'i').toLowerCase().replace(/\s+/g, ' ')
  // Folding drops marks, so keep a map back to the line's characters.
  const map: number[] = []
  let folded = ''
  units.forEach((u, i) => {
    for (const c of fold(u).split('')) {
      if (c === ' ' && folded.endsWith(' ')) continue
      folded += c
      map.push(i)
    }
  })
  return { folded, map }
}

/** The pattern's matches in one line, as its first and last glyph. */
function patternRanges({ folded, map }: { folded: string; map: number[] }, pattern: RedactPattern): Range[] {
  const out: Range[] = []
  for (const m of folded.matchAll(PATTERNS[pattern])) {
    if (pattern === 'ip') {
      for (const [at, n] of ipRanges(m[0])) out.push([map[m.index! + at]!, map[m.index! + at + n - 1]!])
      continue
    }
    let length = m[0].length
    if (pattern === 'card') length = cardEnd(m[0])
    if (length <= 0) continue
    if (pattern === 'iban' && !ibanValid(m[0])) continue
    // Seven digits are enough after a word such as "Tel", not after a country code.
    if (pattern === 'phone' && /^(?:\+|00)/.test(m[0]) && m[0].replace(/\D/g, '').length < 8) continue
    out.push([map[m.index!]!, map[m.index! + length - 1]!])
  }
  return out
}

/** A page Recognize text would read: hardly any letters, and a picture or letters that map to nothing. */
function needsRecognition(doc: PdfDoc, page: number, lines: TextLine[]): boolean {
  if (countLetters(lines) > HAS_TEXT) return false
  return unreadable(lines.map((l) => l.text).join('')) || pagePictures(doc, page).length > 0
}

export interface RedactSearch {
  hits: RedactHit[]
  /** With "Whole words": how many more matches are part of a longer word, and so not in `hits`. */
  inside: number
  /** When nothing was found: how many pages have no text to search until it is recognised. */
  noText: number
}

/**
 * Finds words or patterns to redact. Words are found wherever the app's Find finds them (its own
 * folding and its joining of wrapped lines, text.ts), and beyond it with any digits; a match that
 * wraps has a box on each line. Patterns run on each line with Arabic-Indic digits read as digits.
 */
export function findToRedact(doc: PdfDoc, query: { words: string[]; patterns: RedactPattern[]; wholeWords: boolean }): RedactSearch {
  const hits: RedactHit[] = []
  let inside = 0
  let noText = 0
  // One word typed in two spellings that compare alike is searched once.
  const words = [...new Set(query.words.map((w) => foldQuery(plain(w))).filter(Boolean))]
  for (let p = 0; p < doc.countPages(); p++) {
    const lines = extractLines(doc, p)
    const found: Array<{ line: number; hit: RedactHit }> = []
    // The letters each search has found so far, so that what a row's other readings add is only what is new.
    const covered = new Map<string, Set<Glyph>>()
    const cover = (what: string, m: RunMatch): boolean => {
      const seen = covered.get(what) ?? new Set<Glyph>()
      covered.set(what, seen)
      const fresh = [...m.glyphs].some((g) => !/\s/.test(g.c) && !seen.has(g))
      for (const g of m.glyphs) seen.add(g)
      return fresh
    }
    let lineOf = 0
    for (const run of textRuns(lines)) {
      const add = ({ run: read, range: [a, b] }: RunMatch): void => {
        const boxes = runBoxes(read, a, b)
        const touched = read.where.slice(a, b + 1).filter((w) => w !== null)
        if (!boxes.length || !touched.length) return
        const first = touched[0]![0]
        const context = run.lines.slice(first, touched[touched.length - 1]![0] + 1).map((l) => l.text.trim())
        found.push({ line: lineOf + first, hit: { page: p, boxes, text: read.units.slice(a, b + 1).join(''), context: context.join(' ').slice(0, 120) } })
      }
      for (const word of words) {
        const all = matchRun(run, (units) => merged(matchUnits(units.map(plain), word, { overlapping: true })))
        const chosen = query.wholeWords ? matchRun(run, (units) => merged(matchUnits(units.map(plain), word, { overlapping: true, wholeWords: true, wordChar: WORD_CHAR }))) : all
        chosen.forEach((m) => {
          cover(`word ${word}`, m)
          add(m)
        })
        inside += all.filter((m) => !chosen.some((c) => [...m.glyphs].some((g) => c.glyphs.has(g)))).length
      }
      lineOf += run.lines.length
    }
    if (query.patterns.length)
      textRuns(lines, false).forEach((run, i) => {
        for (const pattern of query.patterns)
          for (const m of matchRun(run, (units) => patternRanges(foldForPatterns(units), pattern))) {
            cover(pattern, m)
            found.push({ line: i, hit: { page: p, boxes: runBoxes(m.run, ...m.range), text: m.run.units.slice(m.range[0], m.range[1] + 1).join(''), context: lines[i]!.text.trim().slice(0, 120) } })
          }
      })
    for (const { line, readings } of rowReadings(lines))
      for (const run of readings) {
        const look = (what: string, ranges: (units: string[]) => Range[]): void => {
          for (const m of matchRun(run, ranges))
            if (cover(what, m)) found.push({ line, hit: { page: p, boxes: runBoxes(m.run, ...m.range), text: m.run.units.slice(m.range[0], m.range[1] + 1).join(''), context: run.lines[0]!.text.trim().slice(0, 120) } })
        }
        for (const pattern of query.patterns) look(pattern, (units) => patternRanges(foldForPatterns(units), pattern))
        for (const word of words) look(`word ${word}`, (units) => merged(matchUnits(units.map(plain), word, { overlapping: true, ...(query.wholeWords ? { wholeWords: true, wordChar: WORD_CHAR } : {}) })))
      }
    // Down the page, whatever found it.
    hits.push(...found.sort((x, y) => x.line - y.line).map((f) => f.hit))
    if (!hits.length && needsRecognition(doc, p, lines)) noText++
  }
  return { hits, inside, noText: hits.length ? 0 : noText }
}

/**
 * Adds redaction marks (Redact annotations, a red outline until applied). A mark with `fit` is on
 * text (from Find, or dragged along a line) and is drawn as tight as its letters; an area drawn by
 * hand stays as it was drawn.
 */
export function markForRedaction(bytes: Uint8Array, marks: Array<{ page: number; box: Box; fit?: boolean | undefined }>, password?: string, author?: string): Uint8Array {
  const doc = openPdf(bytes, password)
  try {
    const byPage = new Map<number, typeof marks>()
    for (const m of marks) byPage.set(m.page, [...(byPage.get(m.page) ?? []), m])
    for (const [p, wanted] of byPage) {
      if (p < 0 || p >= doc.countPages()) throw new PdfError('bad-arguments', 'No such page.')
      const boxes = [...wanted.filter((m) => !m.fit).map((m) => m.box), ...fittedMarks(doc, p, wanted.filter((m) => m.fit).map((m) => m.box))]
      const page = doc.loadPage(p) as mupdf.PDFPage
      try {
        for (const box of boxes) {
          // A little room around text, so the tops and tails of letters go too.
          const annot = page.createAnnotation('Redact')
          annot.setRect([box[0] - 0.5, box[1] - 0.5, box[2] + 0.5, box[3] + 0.5])
          annot.setAuthor(author || BRAND.name)
          annot.setCreationDate(new Date())
          annot.update()
        }
      } finally {
        free(page)
      }
    }
    return saveBytes(doc)
  } finally {
    free(doc)
  }
}

/**
 * What a mark covers: a shape for each line of its phrase, as other programs write marks on text,
 * or its rectangle. Only the shapes are taken out, so the rectangle around them, painted, hid words
 * that stayed in the file (§157). A mark of no size covers nothing.
 */
function boxesOf(mark: mupdf.PDFAnnotation): Box[] {
  const shapes = mark.hasQuadPoints() ? mark.getQuadPoints() : []
  const boxes = shapes.map((q): Box => {
    const xs = [q[0], q[2], q[4], q[6]]
    const ys = [q[1], q[3], q[5], q[7]]
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  })
  return (boxes.length ? boxes : [mark.getRect() as Box]).filter((b) => b[2] - b[0] > 0.01 && b[3] - b[1] > 0.01)
}

/** Every mark waiting to be applied, one box for each shape it has. */
export function redactionMarks(doc: PdfDoc): Array<{ page: number; box: Box }> {
  const out: Array<{ page: number; box: Box }> = []
  for (let p = 0; p < doc.countPages(); p++) {
    const page = doc.loadPage(p) as mupdf.PDFPage
    try {
      for (const a of page.getAnnotations()) if (a.getType() === 'Redact') for (const box of boxesOf(a)) out.push({ page: p, box })
    } finally {
      free(page)
    }
  }
  return out
}

/** The object numbers of the marks on `pages`, to take what belongs to them with them (§102). */
function redactionMarkObjects(doc: PdfDoc, pages: number[]): number[] {
  const out: number[] = []
  for (const p of pages) {
    const page = doc.loadPage(p) as mupdf.PDFPage
    try {
      for (const a of page.getAnnotations()) {
        if (a.getType() !== 'Redact') continue
        const obj = a.getObject()
        if (obj.isIndirect()) out.push(obj.asIndirect())
      }
    } finally {
      free(page)
    }
  }
  return out
}

/** Removes the one mark with `box` (as `redactionMarks` gave it), all its shapes. */
export function removeRedactionMark(bytes: Uint8Array, pageIndex: number, box: Box, password?: string): Uint8Array {
  const doc = openPdf(bytes, password)
  try {
    const page = doc.loadPage(pageIndex) as mupdf.PDFPage
    try {
      const mark = page.getAnnotations().find((a) => a.getType() === 'Redact' && boxesOf(a).some((b) => b.every((v, i) => Math.abs(v - box[i]!) < 1)))
      if (!mark) throw new PdfError('bad-arguments', 'That mark is no longer there.')
      // What belongs to the mark goes with it: a reply to it, and its pop-up, would otherwise be
      // left answering a mark that is no longer there, and keep it in the file (§102).
      const obj = mark.getObject()
      const num = obj.isIndirect() ? obj.asIndirect() : -1
      page.deleteAnnotation(mark)
      if (num > 0) removeThreads(doc, [num])
    } finally {
      free(page)
    }
    return saveBytes(doc)
  } finally {
    free(doc)
  }
}

export function clearRedactionMarks(bytes: Uint8Array, password?: string): Uint8Array {
  const doc = openPdf(bytes, password)
  try {
    const marks: number[] = []
    for (let p = 0; p < doc.countPages(); p++) {
      const page = doc.loadPage(p) as mupdf.PDFPage
      try {
        for (const a of page.getAnnotations()) {
          if (a.getType() !== 'Redact') continue
          const obj = a.getObject()
          if (obj.isIndirect()) marks.push(obj.asIndirect())
          page.deleteAnnotation(a)
        }
      } finally {
        free(page)
      }
    }
    // What belongs to the marks goes with them (§102): a reply left answering a mark that is no
    // longer there would be listed as a comment, and would keep the mark in the file.
    if (marks.length) removeThreads(doc, marks)
    return saveBytes(doc)
  } finally {
    free(doc)
  }
}

/**
 * Actions that run something, send or fetch data, or open another file — what Acrobat's Remove
 * Hidden Information takes out as "links, actions and JavaScripts". Going to a page (GoTo) and web
 * addresses (URI) are left: they are what a reader sees and follows.
 */
const RISKY_ACTIONS = new Set(['JavaScript', 'Launch', 'SubmitForm', 'ImportData', 'Rendition', 'GoToE', 'GoToR', 'Movie', 'Sound'])

/** Whether an action, or one chained after it (/Next), is one of RISKY_ACTIONS. */
function risky(action: mupdf.PDFObject, depth = 0): boolean {
  if (depth > 32) return true
  if (action.isArray()) {
    for (let i = 0; i < action.length; i++) if (risky(action.get(i), depth + 1)) return true
    return false
  }
  if (!action.isDictionary()) return false
  const s = action.get('S')
  if (s.isName() && RISKY_ACTIONS.has(s.asName())) return true
  const next = action.get('Next')
  return next.isNull() ? false : risky(next, depth + 1)
}

/** Takes the scripts and risky actions off a dictionary (an annotation, a field, an outline item). */
function disarm(obj: mupdf.PDFObject): void {
  if (!obj.isDictionary()) return
  obj.delete('AA')
  const a = obj.get('A')
  if (!a.isNull() && risky(a)) obj.delete('A')
}

/**
 * Removes what a document carries besides its pages (as Acrobat's Remove Hidden Information
 * does): metadata, attached files (the attachments list, file
 * attachment annotations and associated files /AF), scripts and risky actions (document, pages,
 * links, fields, bookmarks), other programs' private data (/PieceInfo), page thumbnails, and an
 * XFA form (which also carries the form's data).
 */
function sanitize(doc: PdfDoc): void {
  const trailer = doc.getTrailer()
  const root = trailer.get('Root')
  trailer.delete('Info')
  if (root.isDictionary()) {
    for (const key of ['Metadata', 'OpenAction', 'AA', 'AF', 'PieceInfo', 'Collection', 'NeedsRendering']) root.delete(key)
    const names = root.get('Names')
    if (names.isDictionary()) {
      names.delete('EmbeddedFiles')
      names.delete('JavaScript')
    }
    const acro = root.get('AcroForm')
    if (acro.isDictionary()) {
      acro.delete('XFA')
      // Every field, its kids too (a script can sit on a parent field).
      const seen = new Set<number>()
      const walk = (field: mupdf.PDFObject, depth: number): void => {
        if (depth > 32 || !field.isDictionary()) return
        if (field.isIndirect()) {
          if (seen.has(field.asIndirect())) return
          seen.add(field.asIndirect())
        }
        disarm(field)
        const kids = field.get('Kids')
        if (kids.isArray()) for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1)
      }
      const fields = acro.get('Fields')
      if (fields.isArray()) for (let i = 0; i < fields.length; i++) walk(fields.get(i), 0)
    }
    // Bookmarks stay; a script or a launch behind one does not.
    const outlines = root.get('Outlines')
    if (outlines.isDictionary()) {
      const seen = new Set<number>()
      const walk = (item: mupdf.PDFObject, depth: number): void => {
        for (let k = 0; item.isDictionary() && k < 100000 && depth < 64; k++) {
          if (item.isIndirect()) {
            if (seen.has(item.asIndirect())) return
            seen.add(item.asIndirect())
          }
          disarm(item)
          walk(item.get('First'), depth + 1)
          item = item.get('Next')
        }
      }
      walk(outlines.get('First'), 0)
    }
  }
  const files: number[] = []
  for (let p = 0; p < doc.countPages(); p++) {
    const page = doc.findPage(p)
    for (const key of ['AA', 'Metadata', 'PieceInfo', 'Thumb', 'AF']) page.delete(key)
    const annots = page.get('Annots')
    if (!annots.isArray()) continue
    // An attached file goes with its pop-up (the pop-up is listed on the page too).
    const gone = new Set<number>()
    const popups = new Set<number>()
    for (let i = 0; i < annots.length; i++) {
      const annot = annots.get(i)
      if (!annot.isDictionary()) continue
      const type = annot.get('Subtype')
      if (type.isName() && type.asName() === 'FileAttachment') {
        if (annot.isIndirect()) files.push(annot.asIndirect())
        else {
          gone.add(i)
          const popup = annot.get('Popup')
          if (popup.isIndirect()) popups.add(popup.asIndirect())
        }
        continue
      }
      disarm(annot)
      annot.delete('AF')
      annot.delete('PieceInfo')
    }
    for (let i = 0; i < annots.length; i++) {
      const annot = annots.get(i)
      if (annot.isIndirect() && popups.has(annot.asIndirect())) gone.add(i)
    }
    for (const i of [...gone].sort((a, b) => b - a)) annots.delete(i)
  }
  // With what was said about it: a reply, or a pop-up, would keep the file in the document.
  if (files.length) removeThreads(doc, files)
}

/**
 * Metadata, private data and associated files sit on images, fonts and forms too: an image's XMP
 * can carry the camera and the place it was taken. Only an entry holding that kind of data goes:
 * a resource map may call one of its resources Metadata or PieceInfo, and that name stays.
 * Runs on the saved file, opened again: walking every object of a document that redaction has
 * just changed in memory made MuPDF read some content streams back wrongly.
 */
function withoutOwnedHiddenData(bytes: Uint8Array, password?: string): Uint8Array {
  const doc = openPdf(bytes, password)
  try {
    return stripOwnedHiddenData(doc) ? rewritten(doc, password) : bytes
  } finally {
    free(doc)
  }
}

function stripOwnedHiddenData(doc: PdfDoc): boolean {
  const isType = (o: mupdf.PDFObject, key: string, value: string): boolean => {
    const v = o.get(key)
    return v.isName() && v.asName() === value
  }
  const isFilespec = (o: mupdf.PDFObject): boolean => o.isDictionary() && !o.isStream() && (isType(o, 'Type', 'Filespec') || !o.get('EF').isNull() || !o.get('F').isNull() || !o.get('UF').isNull())
  let changed = false
  // Every object the document reaches, from the trailer.
  const seen = new Set<number>()
  const stack: mupdf.PDFObject[] = [doc.getTrailer()]
  const count = doc.countObjects()
  for (let budget = 5_000_000; stack.length > 0 && budget > 0; budget--) {
    let obj = stack.pop()!
    if (obj.isIndirect()) {
      const n = obj.asIndirect()
      if (seen.has(n)) continue
      seen.add(n)
      if (n <= 0 || n >= count) continue
      obj = obj.resolve()
    }
    if (obj.isArray()) {
      obj.forEach((v) => stack.push(v))
      continue
    }
    if (!obj.isDictionary()) continue
    strip(obj)
    obj.forEach((v) => stack.push(v))
  }
  return changed

  function strip(obj: mupdf.PDFObject): boolean {
    const before = changed
    const metadata = obj.get('Metadata')
    if (metadata.isStream() && (isType(metadata, 'Type', 'Metadata') || isType(metadata, 'Subtype', 'XML'))) {
      obj.delete('Metadata')
      changed = true
    }
    const piece = obj.get('PieceInfo')
    if (piece.isDictionary() && !piece.isStream()) {
      obj.delete('PieceInfo')
      changed = true
    }
    const af = obj.get('AF')
    if (af.isArray() && af.length > 0) {
      let files = true
      for (let i = 0; i < af.length; i++) if (!isFilespec(af.get(i))) files = false
      if (files) {
        obj.delete('AF')
        changed = true
      }
    }
    return changed !== before
  }
}

export interface RedactOptions {
  fill: [number, number, number]
  /** Written in each box, as Acrobat's overlay text. */
  label?: string
  /** Remove metadata, attachments and scripts too. */
  sanitize: boolean
}

const overlaps = (a: Box, b: Box): boolean => Math.min(a[2], b[2]) > Math.max(a[0], b[0]) && Math.min(a[3], b[3]) > Math.max(a[1], b[1])

/** Whether an annotation's /Rect is exactly four finite numbers (indirect ones resolved). */
function readableRect(obj: mupdf.PDFObject): boolean {
  try {
    const rect = obj.get('Rect')
    if (!rect.isArray() || rect.length !== 4) return false
    for (let i = 0; i < 4; i++) {
      const v = rect.get(i)
      if (!v.isNumber() || !Number.isFinite(v.asNumber())) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Whether an annotation or widget lies on any of the marks. One whose /Rect cannot be read (a
 * name among the numbers, too few or too many, missing) has no place we can trust: MuPDF reads
 * it as some box elsewhere, while another reader may draw it on the mark, so on a page being
 * redacted it counts as touching the marks and goes, its text with it.
 */
function touchesMarks(boxes: Box[], a: mupdf.PDFAnnotation | mupdf.PDFWidget): boolean {
  if (!readableRect(a.getObject())) return true
  const b = a.getBounds() as Box
  return boxes.some((m) => overlaps(m, b))
}

const textOf = (o: mupdf.PDFObject, key: string): string => {
  try {
    const v = o.getInheritable(key)
    return v.isString() ? v.asString() : v.isName() ? v.asName() : ''
  } catch {
    return ''
  }
}

/**
 * What lies on a page's marks besides its content (R2): every annotation that touches a mark —
 * notes, highlights, stamps (with their text kept in our /HonoPDF spec), ink, shapes, text
 * boxes — with their pop-ups and replies, and every form field with a widget there (the whole
 * field: its value is shared by all its widgets). Readers draw these above the black box, and
 * their text stays in the file.
 */
function removeCovered(doc: PdfDoc, pageIndex: number, boxes: Box[]): void {
  const page = doc.loadPage(pageIndex) as mupdf.PDFPage
  const annots: number[] = []
  const widgets: mupdf.PDFObject[] = []
  try {
    // An entry written as a dictionary of its own in /Annots has no object number to collect: it
    // is taken off the page here, or a comment under a mark stayed in the file (§102).
    const inline: mupdf.PDFAnnotation[] = []
    for (const a of page.getAnnotations()) {
      const type = a.getType()
      // The marks themselves go when applied; a pop-up goes with its note.
      if (type === 'Redact' || type === 'Popup') continue
      if (!touchesMarks(boxes, a)) continue
      const obj = a.getObject()
      if (obj.isIndirect()) annots.push(obj.asIndirect())
      else inline.push(a)
    }
    for (const w of page.getWidgets()) if (touchesMarks(boxes, w)) widgets.push(w.getObject())
    for (const a of inline) page.deleteAnnotation(a)
  } finally {
    free(page)
  }
  if (widgets.length) {
    removeFieldsOf(doc, widgets)
    // The same form written in XFA holds the field's value too.
    dropXfa(doc)
  }
  // Their replies go too, also those on other pages (they may quote the redacted words).
  if (annots.length) removeThreads(doc, annots)
}

/**
 * Characters still readable on the marks of `check`: text on the page (our own boxes and labels
 * aside — only the overlay XObjects named in `overlays` are left out, nothing else), and the
 * comments and field values of anything still lying on a mark. `partly`: how many letters of
 * `before` went although less than half of them was under a mark.
 */
function leftoverUnder(check: PdfDoc, pages: number[], marks: Array<{ page: number; box: Box }>, overlays: Map<number, Set<string>>, before: Map<number, Letter[]>): { leftover: number; partly: number } {
  let leftover = 0
  let partly = 0
  for (const p of pages) {
    const boxes = marks.filter((m) => m.page === p).map((m) => m.box)
    // Our overlay is blanked in this copy only, so the label's letters are not counted.
    const ours = overlays.get(p)
    const xobjects = check.findPage(p).getInheritable('Resources')
    const dict = xobjects.isDictionary() ? xobjects.get('XObject') : null
    if (ours && dict?.isDictionary()) for (const name of ours) if (dict.get(name).isStream()) dict.get(name).writeStream(new Uint8Array(0))
    // Letters whose middle is outside the marks but whose ink is under them count too, in every layer.
    const now = lettersNear(check, p, boxes)
    leftover += now.filter((l) => !/[\s\p{Cn}\p{Cf}]/u.test(l.c) && l.c !== UNMAPPED && !boxes.some((b) => centreInside(l, b)) && mustGo(l, boxes)).length
    partly += partlyMarked(before.get(p) ?? [], now, boxes).length
    for (const line of extractLines(check, p))
      for (const g of line.glyphs) {
        if (/\s/.test(g.c)) continue
        const cx = (g.box[0] + g.box[2]) / 2
        const cy = (g.box[1] + g.box[3]) / 2
        if (boxes.some((b) => cx > b[0] && cx < b[2] && cy > b[1] && cy < b[3])) leftover++
      }
    const page = check.loadPage(p) as mupdf.PDFPage
    try {
      for (const a of [...page.getAnnotations(), ...page.getWidgets()]) {
        const type = a.getType()
        if (type === 'Popup' || type === 'Redact') continue
        if (!touchesMarks(boxes, a)) continue
        const obj = a.getObject()
        const words = (textOf(obj, 'Contents') + textOf(obj, 'V') + textOf(obj, 'RC')).replace(/\s/g, '')
        leftover += Math.max(1, [...words].length)
      }
    } finally {
      free(page)
    }
  }
  return { leftover, partly }
}

/** XObject names in each page's resources, to tell afterwards which ones the overlay added. */
function xobjectNames(doc: PdfDoc, pages: number[]): Map<number, Set<string>> {
  const out = new Map<number, Set<string>>()
  for (const p of pages) {
    const names = new Set<string>()
    const resources = doc.findPage(p).getInheritable('Resources')
    const dict = resources.isDictionary() ? resources.get('XObject') : null
    if (dict?.isDictionary()) dict.forEach((_v, key) => names.add(String(key)))
    out.set(p, names)
  }
  return out
}

/**
 * The whole file written again, keeping only what is still used (R1). An incremental save
 * (what a signed file normally gets, §53) or the quick snapshot would keep the old content
 * streams — the redacted text — in the file, for anyone to read back.
 *
 * It is written twice. Copying one object's entries into another leaves both holding the same inner
 * dictionary, and MuPDF's clean-up numbers what that names twice over: pictures, fonts and forms
 * were lost from the saved file (measured on 1.28.1 and 1.28.6). Written plainly and opened again,
 * every object has its own.
 */
function rewritten(doc: PdfDoc, password?: string): Uint8Array {
  dropUsageRights(doc)
  const plain = doc.saveToBuffer('compress')
  let again: PdfDoc | undefined
  let buffer: mupdf.Buffer | undefined
  try {
    again = openPdf(new Uint8Array(plain.asUint8Array()), password)
    buffer = again.saveToBuffer('garbage=deduplicate,compress')
    return new Uint8Array(buffer.asUint8Array())
  } finally {
    free(plain, buffer, again)
  }
}

/**
 * Applies every redaction mark. Returns how many areas went, how many characters were found
 * under them afterwards (must be 0), and whether the file was signed: its signatures no longer
 * hold, since the whole file is rewritten (as Acrobat warns). `partly` counts letters that had to
 * go though a mark covers less than half of them, so the person can be told.
 */
export async function applyRedactions(bytes: Uint8Array, options: RedactOptions, password?: string): Promise<{ bytes: Uint8Array; areas: number; pages: number; leftover: number; partly: number; signed: boolean }> {
  const doc = openPdf(bytes, password)
  try {
    const marks = redactionMarks(doc)
    if (marks.length === 0) throw new PdfError('bad-arguments', 'Mark something to redact first.')
    const signed = isSigned(doc)
    const pages = [...new Set(marks.map((m) => m.page))]
    for (const p of pages)
      removeCovered(
        doc,
        p,
        marks.filter((m) => m.page === p).map((m) => m.box)
      )
    // Collected before the marks are applied and taken off the pages; their replies go after.
    const markObjects = redactionMarkObjects(doc, pages)
    const drawn = drawnResources(doc, pages)
    const before = new Map<number, Letter[]>()
    for (const p of pages) {
      const boxes = marks.filter((m) => m.page === p).map((m) => m.box)
      const letters = lettersNear(doc, p, boxes)
      before.set(p, letters)
      // MuPDF's rewrite of the page misreads T*, ' and " after a Td and can move text far from the
      // marks: every move is made explicit first (decisions §58).
      const steady = (): void => {
        try {
          explicitLeading(doc, p)
        } catch {
          // left as it is
        }
      }
      steady()
      ownFormResources(doc, p)
      liftStencils(doc, p)
      // The text first where a mark reaches into the lines beside it, so that they stay.
      const textDone = removeMarkedText(doc, p, boxes, letters, steady)
      const page = doc.loadPage(p) as mupdf.PDFPage
      try {
        // The removed text's /ActualText and /Alt go with it.
        // A drawing goes when it touches a mark at all, not only when a mark covers it whole: a
        // drawing that reaches past the mark's edge — an outlined word, a signature, a line of a
        // chart — otherwise keeps every one of its drawing instructions in the file, under the
        // painted box, for anyone to read back (§105).
        clearReplacementText(doc, p, () => page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_PIXELS, mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_TOUCHED, textDone ? mupdf.PDFPage.REDACT_TEXT_NONE : mupdf.PDFPage.REDACT_TEXT_REMOVE))
      } finally {
        free(page)
      }
      // Letters drawn as a clip are left by that, for anyone to trace (§157).
      cutClips(doc, p, boxes)
      dropUnused(doc, p)
    }
    dropHiddenCopies(doc, pages)
    // A reply to a mark goes with the mark (§102): left behind, its /IRT would keep the mark
    // dictionary — the area it covered, and who marked it — in the saved file.
    if (markObjects.length) removeThreads(doc, markObjects)
    // What went may still be named by resources the page shared with others (inherited, shared).
    unlinkRemoved(doc, drawn, dropThumbnails(doc))
    // The boxes (and labels) are drawn onto the pages themselves, so they cannot be removed.
    const frames = pages.map((p) => pageFrame(doc, p))
    const overlay = await PDFDocument.create()
    const fonts = new FontSet(overlay)
    for (const frame of frames) {
      const sheet = overlay.addPage([frame.width, frame.height])
      for (const m of marks.filter((x) => x.page === frame.index)) {
        const [x0, y0, x1, y1] = m.box
        sheet.drawRectangle({ x: x0, y: frame.height - y1, width: x1 - x0, height: y1 - y0, color: rgb(...options.fill) })
        if (options.label) {
          const h = y1 - y0
          let size = Math.min(12, h * 0.7)
          const width = (await measureLine(fonts, options.label, size, true)).width
          if (width > x1 - x0 - 4) size = Math.max(3, size * ((x1 - x0 - 4) / width))
          const light = options.fill[0] * 0.3 + options.fill[1] * 0.59 + options.fill[2] * 0.11 > 0.55
          await drawLine(fonts, sheet, options.label, { x: (x0 + x1) / 2, y: frame.height - (y0 + y1) / 2, alignX: 0.5, centreY: true }, { size, bold: true, colour: light ? '#000000' : '#ffffff', opacity: 1, rotation: 0 })
        }
      }
    }
    const namesBefore = xobjectNames(doc, pages)
    placeOverlay(doc, new Uint8Array(await overlay.save()), frames)
    const after = xobjectNames(doc, pages)
    const overlays = new Map([...after].map(([p, names]) => [p, new Set([...names].filter((n) => !namesBefore.get(p)?.has(n)))]))
    if (options.sanitize) sanitize(doc)
    // A removed comment's tag would still write it, its text included, into the file.
    dropRemovedAnnotRefs(doc)
    const out = options.sanitize ? withoutOwnedHiddenData(rewritten(doc, password), password) : rewritten(doc, password)
    // Check the saved file: nothing readable is left under any mark.
    const check = openPdf(out, password)
    try {
      return { bytes: out, areas: marks.length, pages: pages.length, ...leftoverUnder(check, pages, marks, overlays, before), signed }
    } finally {
      free(check)
    }
  } finally {
    free(doc)
  }
}
