import { createHash } from 'node:crypto'
import fontkit from '@pdf-lib/fontkit'
import { free, mupdf, type PdfDoc } from '../mupdf'
import { docBracketsAsRead, learntMarks } from '../paragraphs'
import { cffInfo, readTables, sfnt, W } from '../webfont'
import { westernDrawnFonts, type WesternDigits } from './digitshapes'
import { writeTrueType, type ArabicRules, type Kern, type MarkAnchors, type OutlineGlyph, type PathCommand } from './truetype'
import { type3Outlines } from './type3'

/**
 * "Keep original fonts" (docs/decisions.md §135): the PDF's own fonts, embedded in the Word and
 * PowerPoint files so the text looks as printed on a PC that lacks them.
 *
 * Each font is rebuilt from what the pages draw with it: every glyph the page shows (MuPDF's glyph
 * id, already through the font's CIDToGIDMap, encoding or cmap) with the letters it stands for.
 * Its outline is taken from the font file in the PDF (TrueType or CFF, through fontkit) and the font
 * written afresh as TrueType (truetype.ts): Office ignores embedded CFF (measured), subsets often
 * have no Unicode map, and one font name may be split over several subsets on a page.
 *
 * Arabic: a PDF draws the joined forms itself, and its subsets carry no rules to join letters.
 * Each Arabic letter drawn is given the form its neighbours in the word say (initial, medial, final,
 * isolated; lam-alef ligatures), and the font gets the GSUB rules that put that very glyph there.
 * When the page's forms disagree, the font's Arabic is not used (the stand-in keeps it).
 *
 * Licences: a font whose OS/2 fsType forbids embedding (restricted) or allows it only for preview
 * and print (Word then opens the whole document read-only) is not kept.
 */

export interface KeptFont {
  /** The family name in the Office file: the PDF's name and a short tag, unique per font. */
  name: string
  ttf: Uint8Array
  fsType: number
  /** It has letters other than Arabic: Office may draw Latin text in it. */
  latin: boolean
  /** Its Arabic joins: Office may draw Arabic text in it. */
  arabic: boolean
  /** Its glyphs are already bold / slanted (the run is not made bold or italic again). */
  heavy: boolean
  slanted: boolean
  /** Letters it has (Unicode). */
  letters: Set<number>
  /**
   * Letters it draws only inside ligatures (alef maksura only in "لى"), each with those ligatures'
   * letters: not in `letters`, a run may still take the font when each of them is inside one.
   */
  inLigatures?: Map<number, string[]>
}

interface Source {
  name: string
  data: Uint8Array
  cff: boolean
  ascent: number
  descent: number
  fsType: number
  font: ReturnType<typeof fontkit.create> | null
  /** A CFF's accented glyphs built from two others (seacOf), and its glyphs by name, read when first needed. */
  seac?: Map<number, Seac>
  names?: Map<string, number>
  /** A Type 3 font, its glyphs read from their content streams (type3.ts); its glyph ids are its codes. */
  type3?: boolean
}

/** An accented glyph a CFF builds from two others: the accent's offset, and the base's and accent's StandardEncoding codes. */
type Seac = [number, number, number, number]

const plainName = (n: string): string => n.replace(/^[A-Z]{6}\+/, '')

/** StandardEncoding names of what seac builds from: letters, and the accents (0xC1–0xCF) and dotless i. */
const STANDARD = new Map<number, string>([
  ...Array.from({ length: 26 }, (_, i): [number, string] => [0x41 + i, String.fromCharCode(0x41 + i)]),
  ...Array.from({ length: 26 }, (_, i): [number, string] => [0x61 + i, String.fromCharCode(0x61 + i)]),
  [0xc1, 'grave'],
  [0xc2, 'acute'],
  [0xc3, 'circumflex'],
  [0xc4, 'tilde'],
  [0xc5, 'macron'],
  [0xc6, 'breve'],
  [0xc7, 'dotaccent'],
  [0xc8, 'dieresis'],
  [0xca, 'ring'],
  [0xcb, 'cedilla'],
  [0xcd, 'hungarumlaut'],
  [0xce, 'ogonek'],
  [0xcf, 'caron'],
  [0xf5, 'dotlessi']
])

/**
 * The glyphs of a name-keyed CFF that end in `endchar` with four operands (Type 1's seac: an
 * accented letter drawn as its base letter and an accent). fontkit draws them empty: a magazine
 * cover's "Monét" lost its é. Charstrings are read token by token; one that calls a subroutine
 * before its end is not followed.
 */
export function seacOf(cff: Uint8Array): Map<number, Seac> {
  const out = new Map<number, Seac>()
  try {
    const names = cffIndex(cff, cff[2]!)
    const top = cffIndex(cff, names.end)
    const [ts, te] = top.items[0]!
    const dict = cffDict(cff, ts, te)
    const charStrings = dict.get(17)?.[0]
    // A CID-keyed CFF (ROS, 12 30) has no seac.
    if (!charStrings || dict.has(1230)) return out
    cffIndex(cff, charStrings).items.forEach(([start, end], gid) => {
      const stack: number[] = []
      let stems = 0
      for (let i = start; i < end; ) {
        const v = cff[i]!
        if (v === 28) {
          stack.push(((cff[i + 1]! << 24) | (cff[i + 2]! << 16)) >> 16)
          i += 3
        } else if (v >= 32 && v <= 246) {
          stack.push(v - 139)
          i++
        } else if (v >= 247 && v <= 250) {
          stack.push((v - 247) * 256 + cff[i + 1]! + 108)
          i += 2
        } else if (v >= 251 && v <= 254) {
          stack.push(-(v - 251) * 256 - cff[i + 1]! - 108)
          i += 2
        } else if (v === 255) {
          stack.push(((cff[i + 1]! << 24) | (cff[i + 2]! << 16) | (cff[i + 3]! << 8) | cff[i + 4]!) / 65536)
          i += 5
        } else if (v === 12) {
          stack.length = 0
          i += 2
        } else {
          if (v === 14) {
            if (stack.length >= 4) out.set(gid, stack.slice(-4) as Seac)
            return
          }
          if (v === 10 || v === 29) return
          if (v === 1 || v === 3 || v === 18 || v === 23) stems += stack.length >> 1
          i++
          if (v === 19 || v === 20) {
            stems += stack.length >> 1
            i += Math.ceil(stems / 8)
          }
          stack.length = 0
        }
      }
    })
  } catch {
    /* read as far as it goes */
  }
  return out
}

/** A CFF INDEX at `pos`: its items' [start, end) and where it ends. */
function cffIndex(b: Uint8Array, pos: number): { items: Array<[number, number]>; end: number } {
  const count = (b[pos]! << 8) | b[pos + 1]!
  if (count === 0) return { items: [], end: pos + 2 }
  const size = b[pos + 2]!
  const off = (k: number): number => {
    let v = 0
    for (let i = 0; i < size; i++) v = v * 256 + b[pos + 3 + k * size + i]!
    return v
  }
  const base = pos + 3 + (count + 1) * size - 1
  const items: Array<[number, number]> = []
  for (let k = 0; k < count; k++) items.push([base + off(k), base + off(k + 1)])
  return { items, end: base + off(count) }
}

/** A DICT's operators with their integer operands (real numbers read as 0). */
function cffDict(b: Uint8Array, start: number, end: number): Map<number, number[]> {
  const out = new Map<number, number[]>()
  let operands: number[] = []
  for (let i = start; i < end; ) {
    const b0 = b[i]!
    if (b0 <= 21) {
      const op = b0 === 12 ? 1200 + b[i + 1]! : b0
      i += b0 === 12 ? 2 : 1
      out.set(op, operands)
      operands = []
    } else if (b0 === 28) {
      operands.push(((b[i + 1]! << 24) | (b[i + 2]! << 16)) >> 16)
      i += 3
    } else if (b0 === 29) {
      operands.push((b[i + 1]! << 24) | (b[i + 2]! << 16) | (b[i + 3]! << 8) | b[i + 4]!)
      i += 5
    } else if (b0 === 30) {
      i++
      while (i < end && (b[i]! & 0x0f) !== 0x0f && b[i]! >> 4 !== 0x0f) i++
      i++
      operands.push(0)
    } else if (b0 >= 32 && b0 <= 246) {
      operands.push(b0 - 139)
      i++
    } else if (b0 <= 250) {
      operands.push((b0 - 247) * 256 + b[i + 1]! + 108)
      i += 2
    } else {
      operands.push(-(b0 - 251) * 256 - b[i + 1]! - 108)
      i += 2
    }
  }
  return out
}

/**
 * The CFF with each `dotsection` (12 0) made a `drop` (12 18). dotsection is an old hint with no
 * effect on the outline, put around the dots of i and j; fontkit stops at it ("Unknown op"), and a
 * newspaper's "Carly Rae Jepsen gets candid about life" lost every i. Drop on the empty stack does
 * nothing. Charstrings and subroutines are read token by token, so only operators are changed.
 */
function withoutDotsection(cff: Uint8Array): Uint8Array {
  const b = Uint8Array.from(cff)
  try {
    const names = cffIndex(b, b[2]!)
    const top = cffIndex(b, names.end)
    const strings = cffIndex(b, top.end)
    const global = cffIndex(b, strings.end)
    const [ts, te] = top.items[0]!
    const dict = cffDict(b, ts, te)
    const programs: Array<[number, number]> = [...global.items]
    const charStrings = dict.get(17)?.[0]
    if (charStrings) programs.push(...cffIndex(b, charStrings).items)
    const priv = dict.get(18)
    if (priv && priv.length === 2) {
      const subrs = cffDict(b, priv[1]!, priv[1]! + priv[0]!).get(19)?.[0]
      if (subrs) programs.push(...cffIndex(b, priv[1]! + subrs).items)
    }
    for (const [start, end] of programs) {
      let stems = 0
      let stack = 0
      for (let i = start; i < end; ) {
        const v = b[i]!
        if (v === 28) {
          i += 3
          stack++
        } else if (v >= 32 && v <= 246) {
          i++
          stack++
        } else if (v >= 247 && v <= 254) {
          i += 2
          stack++
        } else if (v === 255) {
          i += 5
          stack++
        } else if (v === 12) {
          if (b[i + 1] === 0) b[i + 1] = 18
          i += 2
          stack = 0
        } else {
          // Stem hints add stems; hintmask and cntrmask (with any stems left on the stack) carry a mask of one bit per stem.
          if (v === 1 || v === 3 || v === 18 || v === 23) stems += stack >> 1
          i++
          if (v === 19 || v === 20) {
            stems += stack >> 1
            i += Math.ceil(stems / 8)
          }
          stack = 0
        }
      }
    }
    return b
  } catch {
    return cff
  }
}

/** A bare CFF as an OpenType file fontkit reads outlines from. */
function cffFont(raw: Uint8Array, ascent: number, descent: number): Uint8Array | null {
  const cff = withoutDotsection(raw)
  const info = cffInfo(cff)
  if (!info || info.glyphs < 1) return null
  const [x0, y0, x1, y1] = info.bbox
  const head = new W().u32(0x10000).u32(0x10000).u32(0).u32(0x5f0f3cf5).u16(0).u16(1000).zeros(16).i16(x0).i16(y0).i16(x1).i16(y1).u16(0).u16(8).i16(2).i16(0).i16(0).done()
  const hhea = new W().u32(0x10000).i16(Math.round(ascent)).i16(Math.round(descent)).i16(0).u16(1000).i16(0).i16(0).i16(0).i16(1).i16(0).i16(0).zeros(8).i16(0).u16(1).done()
  const hmtx = new W().u16(500).i16(0).done()
  const maxp = new W().u32(0x5000).u16(info.glyphs).done()
  const cmap = new W().u16(0).u16(1).u16(3).u16(1).u32(12).u16(4).u16(24).u16(0).u16(2).u16(2).u16(0).u16(0).u16(0xffff).u16(0).u16(0xffff).u16(1).u16(0).done()
  const post = new W().u32(0x30000).zeros(28).done()
  return sfnt(
    new Map([
      ['CFF ', cff],
      ['cmap', cmap],
      ['head', head],
      ['hhea', hhea],
      ['hmtx', hmtx],
      ['maxp', maxp],
      ['post', post]
    ]),
    0x4f54544f
  )
}

/** OS/2 fsType of an sfnt (0 when it has no OS/2 table). */
function fsTypeOf(tables: Map<string, Uint8Array> | null): number {
  const os2 = tables?.get('OS/2')
  return os2 && os2.length >= 10 ? (os2[8]! << 8) | os2[9]! : 0
}

/** MuPDF keeps a font's name in 32 bytes (fz_font name[32]): longer names come cut to 31 characters. */
const NAME_LENGTH = 31

type Take = <T extends { destroy(): void } | null | undefined>(o: T) => T

/** A stream's bytes, copied out of MuPDF's buffer (which is freed at once). */
function bytesOf(stream: mupdf.PDFObject): Uint8Array {
  const buffer = stream.readStream()
  try {
    return new Uint8Array(buffer.asUint8Array())
  } finally {
    buffer.destroy()
  }
}

/**
 * A Type 3 font as a source (decisions §137): its glyphs' outlines (type3.ts) behind the few calls
 * the rebuilding makes of a fontkit font. MuPDF names it by its /Name; the height of its letters
 * comes from its descriptor, else its box.
 */
function type3Source(font: mupdf.PDFObject, objectNumber: number, R: (o: mupdf.PDFObject) => mupdf.PDFObject, take: Take): Source | null {
  const own = take(font.get('Name'))
  const name = (own.isName() ? own.asName() : `Type3 (${objectNumber} 0 R)`).slice(0, NAME_LENGTH)
  const read = type3Outlines(font, R, take, (o) => new TextDecoder('latin1').decode(bytesOf(o)))
  if (!read || read.glyphs.size === 0) return null
  const fd = R(take(font.get('FontDescriptor')))
  const box = R(take(font.get('FontBBox')))
  const fm = R(take(font.get('FontMatrix')))
  const scale = fm.isArray() && fm.length === 6 ? take(fm.get(3)).asNumber() * 1000 : 1
  const fromBox = (i: number, d: number): number => (box.isArray() && box.length === 4 ? take(box.get(i)).asNumber() * scale : d)
  const metric = (k: string, d: number): number => {
    if (!fd.isDictionary()) return d
    const v = take(fd.get(k))
    return v.isNumber() && v.asNumber() !== 0 ? v.asNumber() : d
  }
  const glyphs = read.glyphs
  const font3 = {
    numGlyphs: Math.max(...glyphs.keys()) + 1,
    unitsPerEm: 1000,
    getGlyph: (gid: number) => ({ path: { commands: glyphs.get(gid) ?? [] }, name: read.names.get(gid) })
  } as unknown as ReturnType<typeof fontkit.create>
  return { name, data: new Uint8Array(0), cff: true, ascent: metric('Ascent', fromBox(3, 800)), descent: metric('Descent', fromBox(1, -200)), fsType: 0, font: font3, type3: true }
}

/** One font object's file, ready for fontkit; null for fonts that cannot be kept (Type 1, no file). */
function sourceOf(font: mupdf.PDFObject, R: (o: mupdf.PDFObject) => mupdf.PDFObject, take: Take, objectNumber = 0): Source | null {
  if (!font.isDictionary()) return null
  const subtype = take(font.get('Subtype'))
  if (subtype.isName() && subtype.asName() === 'Type3') return type3Source(font, objectNumber, R, take)
  const type0 = subtype.isName() && subtype.asName() === 'Type0'
  const desc = type0 ? R(take(R(take(font.get('DescendantFonts'))).get(0))) : font
  if (!desc.isDictionary()) return null
  // MuPDF names a Type0 font by its descendant ("…HelveticaCYBold", not "…HelveticaCYBold-Identity-H").
  const base = take(desc.get('BaseFont'))
  const outer = take(font.get('BaseFont'))
  const name = (base.isName() ? base.asName() : outer.isName() ? outer.asName() : '').slice(0, NAME_LENGTH)
  if (!name) return null
  const fd = R(take(desc.get('FontDescriptor')))
  if (!fd.isDictionary()) return null
  const num = (k: string, d: number): number => {
    const v = take(fd.get(k))
    return v.isNumber() ? v.asNumber() : d
  }
  const ascent = num('Ascent', 800)
  const descent = num('Descent', -200)
  let source: Source | null = null
  // Streams stay as their references: a resolved stream is only its dictionary (isStream false).
  const tt = take(fd.get('FontFile2'))
  const f3 = take(fd.get('FontFile3'))
  if (tt.isStream()) {
    const data = bytesOf(tt)
    source = { name, data, cff: false, ascent, descent, fsType: fsTypeOf(readTables(data)), font: null }
  } else if (f3.isStream()) {
    const st = take(f3.get('Subtype'))
    const sub = st.isName() ? st.asName() : ''
    const data = bytesOf(f3)
    if (sub === 'OpenType') {
      const tables = readTables(data)
      if (tables?.has('glyf')) source = { name, data, cff: false, ascent, descent, fsType: fsTypeOf(tables), font: null }
      else if (tables?.get('CFF ')) {
        const raw = new Uint8Array(tables.get('CFF ')!)
        const wrapped = cffFont(raw, ascent, descent)
        if (wrapped) source = { name, data: wrapped, cff: true, ascent, descent, fsType: fsTypeOf(tables), font: null, seac: seacOf(raw) }
      }
    } else if (sub === 'Type1C' || sub === 'CIDFontType0C') {
      const wrapped = cffFont(data, ascent, descent)
      if (wrapped) source = { name, data: wrapped, cff: true, ascent, descent, fsType: 0, font: null, seac: seacOf(data) }
    }
  }
  if (!source) return null
  try {
    source.font = fontkit.create(source.data as unknown as Buffer)
    // Read now what is read later: a broken font fails here, not while the export is written.
    if (!(source.font.numGlyphs > 0) || !(source.font.unitsPerEm > 0)) return null
  } catch {
    return null
  }
  return source
}

/**
 * The page's font objects that have a TrueType or CFF file (forms included), by MuPDF's name for
 * them. `cache` holds each font object's source by its object number, so a font used on many
 * pages is read and parsed once. Every object MuPDF hands out here is freed before returning.
 */
export function sourcesOf(doc: PdfDoc, pageIndex: number, cache: Map<number, Source | null>): Map<string, Source[]> {
  const out = new Map<string, Source[]>()
  const taken: Array<{ destroy(): void }> = []
  const take: Take = (o) => {
    if (o) taken.push(o)
    return o
  }
  const R = (o: mupdf.PDFObject): mupdf.PDFObject => (o.isIndirect() ? take(o.resolve()) : o)
  const add = (s: Source | null): void => {
    if (!s) return
    const list = out.get(s.name) ?? []
    if (!list.includes(s)) out.set(s.name, [...list, s])
  }
  const here = new Set<number>()
  const visitFonts = (fonts: mupdf.PDFObject): void => {
    if (!fonts.isDictionary()) return
    fonts.forEach((value) => {
      take(value)
      const num = value.isIndirect() ? value.asIndirect() : 0
      if (num) {
        if (here.has(num)) return
        here.add(num)
        if (cache.has(num)) return add(cache.get(num)!)
      }
      let source: Source | null = null
      try {
        source = sourceOf(R(value), R, take, num)
      } catch {
        source = null
      }
      if (num) cache.set(num, source)
      add(source)
    })
  }
  const visitResources = (res: mupdf.PDFObject, depth: number): void => {
    if (!res.isDictionary() || depth > 4) return
    visitFonts(R(take(res.get('Font'))))
    const xo = R(take(res.get('XObject')))
    if (xo.isDictionary())
      xo.forEach((x) => {
        const form = R(take(x))
        const st = form.isStream() ? take(form.get('Subtype')) : null
        if (st && st.isName() && st.asName() === 'Form') visitResources(R(take(form.get('Resources'))), depth + 1)
      })
  }
  try {
    const page = take(doc.findPage(pageIndex))
    const res = take(page.getInheritable('Resources'))
    if (res) visitResources(R(res), 0)
  } finally {
    for (const o of taken) {
      try {
        o.destroy()
      } catch {
        /* freed */
      }
    }
  }
  return out
}

/** A glyph as the page draws it. */
export interface Shown {
  source: Source
  gid: number
  /** The joined form its code says, when the file maps it to a presentation form (U+FE80–FEFC). */
  form?: Form
  /** The letters it stands for (NFKC). */
  s: string
  x: number
  y: number
  /** Advance in points, and as a share of the size. */
  width: number
  em: number
  size: number
}

const commandsOf = (font: ReturnType<typeof fontkit.create>, gid: number): PathCommand[] => {
  try {
    return ((font.getGlyph(gid).path as unknown as { commands: PathCommand[] }).commands ?? []).map((c) => ({ command: c.command, args: [...c.args] }))
  } catch {
    return []
  }
}

/** A glyph's outline in its font's units; an accented CFF glyph built from its base and accent (seacOf). */
function glyphCommands(source: Source, gid: number): PathCommand[] {
  const font = source.font!
  const own = gid < font.numGlyphs ? commandsOf(font, gid) : []
  const seac = own.length ? undefined : source.seac?.get(gid)
  if (!seac) return own
  if (!source.names) {
    source.names = new Map()
    for (let i = 0; i < font.numGlyphs; i++) {
      try {
        const n = (font.getGlyph(i) as unknown as { name?: string }).name
        if (n && !source.names.has(n)) source.names.set(n, i)
      } catch {
        /* unnamed */
      }
    }
  }
  const [adx, ady, b, a] = seac
  const base = source.names.get(STANDARD.get(b) ?? '')
  const accent = source.names.get(STANDARD.get(a) ?? '')
  if (base === undefined || accent === undefined) return own
  return [...commandsOf(font, base), ...commandsOf(font, accent).map((c) => ({ command: c.command, args: c.args.map((v, i) => v + (i % 2 === 0 ? adx : ady)) }))]
}

const MIRRORED: Record<string, string> = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«', '‹': '›', '›': '‹' }

/**
 * Brackets by the shape drawn. Office mirrors a bracket in right-to-left text: "(" is drawn with the
 * font's ")". A file that names each bracket as read (LibreOffice: the glyph shaped ")" at the right
 * of "(البطاقات)" is "(") would then get the other glyph, and the brackets came out ")البطاقات(".
 * Per page and font: when an Arabic line has a pair whose left one is named as a closing bracket,
 * that font's brackets on the page's Arabic lines are named by their mirror; a font with no pair on
 * the page follows the file (`fileAsRead`, paragraphs.ts docBracketsAsRead), as its text does.
 */
export function shapeBrackets(shown: Shown[], fileAsRead = false): void {
  const lines: Shown[][] = []
  for (const g of [...shown].sort((a, b) => a.y - b.y)) {
    const line = lines.find((l) => Math.abs(l[0]!.y - g.y) < g.size * 0.25)
    if (line) line.push(g)
    else lines.push([g])
  }
  const arabic = lines.filter((l) => l.filter((g) => /\p{Script=Arabic}/u.test(g.s)).length > l.filter((g) => /\p{Script=Latin}/u.test(g.s)).length)
  const asRead = new Map<string, boolean>()
  for (const line of arabic) {
    const fonts = new Set(line.map((g) => g.source.name))
    for (const font of fonts) {
      const brackets = line.filter((g) => g.source.name === font && '()[]{}'.includes(g.s) && g.s.length === 1).sort((a, b) => a.x - b.x)
      if (brackets.some((g) => '([{'.includes(g.s)) && brackets.some((g) => ')]}'.includes(g.s))) asRead.set(font, asRead.get(font) || ')]}'.includes(brackets[0]!.s))
    }
  }
  for (const line of arabic) for (const g of line) if ((asRead.get(g.source.name) ?? fileAsRead) && MIRRORED[g.s]) g.s = MIRRORED[g.s]!
}

/**
 * Where marks sit on their letters. A file that draws each mark as a glyph of its own moves it into
 * place itself (LibreOffice, from the font's mark positioning, which a subset leaves out): Office,
 * given the mark at no advance, drew it at its letter's edge ("أنتِ" had its kasra beside the ta). Each
 * mark drawn on its own is tied to the letter it lies over, the next drawn (a mark comes just before
 * its letter) or else the one before; its origin's offset from that letter's, in ems (y up), is kept
 * per letter glyph and mark: `${glyphKey}>${mark code}`.
 */
export function seeMarks(shown: Shown[], anchors: Map<string, Map<string, Array<[number, number]>>>): void {
  const isMark = (g: Shown): boolean => g.width < 0.01 * g.size && [...g.s].length === 1 && joiningOf(g.s.codePointAt(0)!) === 'T'
  const over = (m: Shown, b: Shown | undefined): boolean => !!b && !isMark(b) && b.width > 0 && b.source.name === m.source.name && Math.abs(b.y - m.y) < b.size && m.x >= b.x - b.size * 0.2 && m.x <= b.x + b.width + b.size * 0.2
  for (let i = 0; i < shown.length; i++) {
    const m = shown[i]!
    if (!isMark(m)) continue
    let next: Shown | undefined
    for (let j = i + 1; j < shown.length && !next; j++) if (!isMark(shown[j]!)) next = shown[j]
    let prev: Shown | undefined
    for (let j = i - 1; j >= 0 && !prev; j--) if (!isMark(shown[j]!)) prev = shown[j]
    const base = over(m, next) ? next! : over(m, prev) ? prev! : null
    if (!base || Math.abs(base.size - m.size) > base.size * 0.01) continue
    const font = anchors.get(m.source.name) ?? new Map<string, Array<[number, number]>>()
    anchors.set(m.source.name, font)
    const key = `${glyphKey(base)}>${m.s.codePointAt(0)}`
    font.set(key, [...(font.get(key) ?? []), [(m.x - base.x) / base.size, (base.y - m.y) / base.size]])
  }
}

/**
 * Arabic letters of one word drawn closer than their advances: the font's kerning, which a subset
 * leaves out (Cairo's "في": the fa over the ya's tail by 0.22 em; without it every heading came out
 * wider). Neighbours on a line, one font and size, no space between, the right one first (reading
 * order): `${glyphKey}>${glyphKey}` → how much closer, in ems (less than nothing).
 */
export function seeKerns(shown: Shown[], kerns: Map<string, Map<string, number[]>>): void {
  const lines: Shown[][] = []
  for (const g of [...shown].sort((a, b) => a.y - b.y)) {
    const line = lines.find((l) => Math.abs(l[0]!.y - g.y) < g.size * 0.05)
    if (line) line.push(g)
    else lines.push([g])
  }
  const arabicLetter = (g: Shown): boolean => {
    const t = joiningOf(g.s.codePointAt(0) ?? 0)
    return t !== null && t !== 'T'
  }
  for (const line of lines) {
    const spaces = line.filter((g) => g.s === ' ')
    const letters = line.filter((g) => g.width > 0.01 * g.size && g.s.trim() !== '').sort((a, b) => a.x - b.x)
    for (let i = 0; i + 1 < letters.length; i++) {
      const a = letters[i]!
      const b = letters[i + 1]!
      if (a.source.name !== b.source.name || Math.abs(a.size - b.size) > a.size * 0.01 || !arabicLetter(a) || !arabicLetter(b)) continue
      if (spaces.some((s) => s.x >= a.x + a.width - 0.01 && s.x < b.x)) continue
      const room = (b.x - (a.x + a.width)) / a.size
      if (room >= -0.01 || room < -0.5) continue
      const font = kerns.get(a.source.name) ?? new Map<string, number[]>()
      kerns.set(a.source.name, font)
      const key = `${glyphKey(b)}>${glyphKey(a)}`
      font.set(key, [...(font.get(key) ?? []), room])
    }
  }
}

/**
 * The room the page leaves for each space it draws, as a share of the size: from the letter before
 * to the letter after, word spacing included. A newspaper's headline font has a space of 0.1 em and
 * the page sets its words 0.3 em apart: Word ran the words together.
 */
function measureSpaces(shown: Shown[], gaps: Map<string, number[]>): void {
  const lines: Shown[][] = []
  for (const g of [...shown].sort((a, b) => a.y - b.y)) {
    const line = lines.find((l) => Math.abs(l[0]!.y - g.y) < g.size * 0.25)
    if (line) line.push(g)
    else lines.push([g])
  }
  for (const line of lines) {
    line.sort((a, b) => a.x - b.x)
    // Glyphs mapped to nothing (tatweel strokes) count as letters: a stretched word is not two.
    const letters = line.filter((g) => (g.s === '' || g.s.trim() !== '') && g.size > 0)
    for (let i = 0; i + 1 < letters.length; i++) {
      const left = letters[i]!
      const right = letters[i + 1]!
      const gap = (right.x - (left.x + left.width)) / left.size
      if (gap <= 0 || gap >= 2) continue
      // A space glyph drawn between them; or none, and a gap wide enough for MuPDF's text to put a
      // space there (words placed one by one), in one font.
      const space = line.find((g) => g.s === ' ' && g.x >= left.x + left.width - 0.01 && g.x < right.x)
      const name = space ? space.source.name : left.source.name === right.source.name && gap >= 0.15 ? left.source.name : null
      if (name) gaps.set(name, [...(gaps.get(name) ?? []), gap])
    }
  }
}

/**
 * Glyphs the page draws in fonts that have a file, each tied to the font object it came from; and
 * each font's space width as a share of the size, when it has a space glyph.
 */
export function shownGlyphs(doc: PdfDoc, pageIndex: number, sources: Map<string, Source[]>, spaces: Map<string, number>): Shown[] {
  const raw: Array<{ key: number; name: string; gid: number; s: string; form?: Form; x: number; y: number; em: number; size: number }> = []
  let page: mupdf.PDFPage | null = null
  // A Type 3 glyph that takes the text's colour (d0, as LibreOffice writes them) MuPDF draws itself: its
  // paths, then the glyph as text to be ignored. That text counts here, for a Type 3 font only.
  const walk = (text: mupdf.Text, ctm: mupdf.Matrix, type3Only: boolean): void =>
      text.walk({
        showGlyph(font: mupdf.Font, trm: mupdf.Matrix, glyph: number, unicode: number, wmode: number) {
          // Nothing may throw back into MuPDF while it draws: an exception skips its clean-up and
          // breaks its heap (a 2015 newspaper page's codes beyond Unicode did).
          try {
            if (wmode !== 0) return
            const m = mupdf.Matrix.concat(trm, ctm)
            // A presentation form's mark (U+FE70–FE7F) is space or tatweel + mark in NFKC: the mark alone.
            const s = unicode > 0 && unicode <= 0x10ffff && (unicode < 0xd800 || unicode > 0xdfff) ? String.fromCodePoint(unicode).normalize('NFKC').replace(MARK_FORM, '') : ''
            if (glyph < 0) {
              // A ligature's further letters (MuPDF gives them no glyph). Not marks after a letter: a
              // glyph used first for "يً" is "يً" wherever it is used (LibreOffice), and its mark is a
              // glyph drawn on its own; the letter's forms were never counted (decisions §137).
              const last = raw[raw.length - 1]
              if (last && s && !(/^\p{M}+$/u.test(s) && /^\p{L}/u.test(last.s))) last.s += s
              return
            }
            const name = font.getName()
            if (!sources.has(name)) return
            if (type3Only && !sources.get(name)!.some((x) => x.type3)) return
            if (!spaces.has(name)) {
              // The glyph the font's own map gives a space; not trusted where codes are not Unicode
              // (a Type 3 font's code 32, or LibreOffice's subsets: a letter 0.95 and 1.25 em wide,
              // and every word gap came out an em wide; decisions §137).
              const space = sources.get(name)!.every((x) => x.type3) ? 0 : font.encodeCharacter(0x20)
              const width = space > 0 ? font.advanceGlyph(space, 0) : 0
              spaces.set(name, width <= 0.6 ? width : 0)
            }
            const size = Math.hypot(m[0], m[1])
            raw.push({ key: Number(font.pointer), name, gid: glyph, s, form: presentationForm(unicode), x: m[4], y: m[5], em: font.advanceGlyph(glyph, 0), size })
          } catch {
            /* skipped */
          }
        }
      })
  const device = new mupdf.Device({
    fillText(text: mupdf.Text, ctm: mupdf.Matrix, cs: mupdf.ColorSpace) {
      walk(text, ctm, false)
      free(text, cs)
    },
    ignoreText(text: mupdf.Text, ctm: mupdf.Matrix) {
      walk(text, ctm, true)
      free(text)
    }
  })
  try {
    page = doc.loadPage(pageIndex) as mupdf.PDFPage
    page.run(device, mupdf.Matrix.identity)
  } catch {
    return []
  } finally {
    try {
      device.close()
    } catch {
      /* closed */
    }
    free(device, page)
  }
  // A mark drawn on its own that the file maps to no mark (LibreOffice's shadda read "9"): the mark it
  // stands for where it is first drawn (paragraphs.ts learntMarks); else it is no letter at all.
  if (raw.some((r) => r.em < 0.01 && r.s.trim() !== '' && !/^\p{M}+$/u.test(r.s))) {
    const learnt = learntMarks(doc)
    for (let i = raw.length - 1; i >= 0; i--) {
      const r = raw[i]!
      if (r.em >= 0.01 || r.s.trim() === '' || /^\p{M}+$/u.test(r.s)) continue
      const mark = learnt.get(r.name)?.get(r.s)
      if (mark) r.s = mark
      else raw.splice(i, 1)
    }
  }
  // Which font object each MuPDF font is: by name, and among objects of one name, the one whose
  // file has outlines for the glyphs drawn (subsets of one font with different letters).
  const chosen = new Map<number, Source>()
  const byKey = new Map<number, typeof raw>()
  for (const r of raw) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r])
  for (const [key, list] of byKey) {
    const candidates = sources.get(list[0]!.name)!
    let best = candidates[0]!
    if (candidates.length > 1) {
      let bestScore = -1
      for (const c of candidates) {
        const score = list.filter((r) => r.s.trim() && r.gid < (c.font?.numGlyphs ?? 0) && glyphCommands(c, r.gid).length > 0).length
        if (score > bestScore) {
          best = c
          bestScore = score
        }
      }
    }
    chosen.set(key, best)
  }
  return raw.map((r) => ({ source: chosen.get(r.key)!, gid: r.gid, s: r.s, form: r.form, x: r.x, y: r.y, width: r.em * r.size, em: r.em, size: r.size }))
}

/* --- Arabic joining ------------------------------------------------------------------------- */

const inRanges = (cp: number, ranges: Array<[number, number]>): boolean => ranges.some(([a, b]) => cp >= a && cp <= b)
const TRANSPARENT: Array<[number, number]> = [
  [0x610, 0x61a],
  [0x64b, 0x65f],
  [0x670, 0x670],
  [0x6d6, 0x6dc],
  [0x6df, 0x6e4],
  [0x6e7, 0x6e8],
  [0x6ea, 0x6ed],
  [0x8d3, 0x8ff]
]
const RIGHT: Array<[number, number]> = [
  [0x622, 0x625],
  [0x627, 0x627],
  [0x629, 0x629],
  [0x62f, 0x632],
  [0x648, 0x648],
  [0x671, 0x673],
  [0x675, 0x677],
  [0x688, 0x699],
  [0x6c0, 0x6c0],
  [0x6c3, 0x6cb],
  [0x6cd, 0x6cd],
  [0x6cf, 0x6cf],
  [0x6d2, 0x6d3],
  [0x6d5, 0x6d5],
  [0x6ee, 0x6ef],
  [0x759, 0x75b],
  [0x76b, 0x76c],
  [0x771, 0x771],
  [0x773, 0x774],
  [0x778, 0x779],
  [0x8aa, 0x8ac],
  [0x8ae, 0x8ae],
  [0x8b1, 0x8b2],
  [0x8b9, 0x8b9]
]
const LETTER: Array<[number, number]> = [
  [0x620, 0x64a],
  [0x66e, 0x66f],
  [0x671, 0x6d3],
  [0x6d5, 0x6d5],
  [0x6ee, 0x6ef],
  [0x6fa, 0x6fc],
  [0x6ff, 0x6ff],
  [0x750, 0x77f],
  [0x8a0, 0x8c9]
]

type Joining = 'D' | 'R' | 'U' | 'T'
export function joiningOf(cp: number): Joining | null {
  if (inRanges(cp, TRANSPARENT)) return 'T'
  if (cp === 0x621 || cp === 0x674) return 'U'
  if (inRanges(cp, RIGHT)) return 'R'
  if (inRanges(cp, LETTER)) return 'D'
  return null
}
const ALEFS = new Set([0x622, 0x623, 0x625, 0x627])

type Form = 'isol' | 'init' | 'medi' | 'fina'

/**
 * The form a presentation-form code stands for (U+FE80–FEFC: each letter's forms in the order
 * isolated, final, initial, medial; alef maksura has two; lam-alef ligatures isolated and final).
 */
const PRESENTATION = ((): Map<number, Form> => {
  const table = new Map<number, Form>()
  let at = 0xfe80
  while (at <= 0xfef4) {
    const base = String.fromCodePoint(at).normalize('NFKC').codePointAt(0)!
    const t = joiningOf(base)
    const forms: Form[] = t === 'D' && base !== 0x649 ? ['isol', 'fina', 'init', 'medi'] : t === 'D' || t === 'R' ? ['isol', 'fina'] : ['isol']
    forms.forEach((f, i) => table.set(at + i, f))
    at += forms.length
  }
  for (let c = 0xfef5; c <= 0xfefc; c++) table.set(c, c % 2 === 1 ? 'isol' : 'fina')
  return table
})()
const presentationForm = (cp: number): Form | undefined => PRESENTATION.get(cp)
/** What NFKC puts before the mark of a presentation-form mark: a space (isolated) or a tatweel (medial). */
const MARK_FORM = new RegExp(`^[ ${String.fromCodePoint(0x640)}](?=\\p{M})`, 'u')

/** A letter in a word as the page draws it: its letter and form (`cp|form`; null for a ligature or an unmapped glyph), and its glyph. */
interface WordGlyph {
  key: string | null
  glyph: string
  x: number
  em: number
  size: number
}

/** Arabic glyphs seen per letter and form (counts per glyph), lam-alef ligatures, marks. */
export interface ArabicSeen {
  forms: Map<string, Map<string, number>>
  ligatures: Map<string, Map<string, number>>
  marks: Map<number, Map<string, number>>
  /** Glyphs that stand for two marks (U+FC5E–FC63: shadda with a vowel), by those marks. */
  markLigatures: Map<string, Map<string, number>>
  /** The page's words, letter by letter in logical order: how pairs of letters are drawn. */
  words: WordGlyph[][]
}

const glyphKey = (g: Shown): string => `${g.source.name}#${g.source.data.length}#${g.gid}`

const count = (map: Map<string, Map<string, number>> | Map<number, Map<string, number>>, key: string | number, glyph: string): void => {
  const m = (map as Map<string | number, Map<string, number>>).get(key) ?? new Map<string, number>()
  m.set(glyph, (m.get(glyph) ?? 0) + 1)
  ;(map as Map<string | number, Map<string, number>>).set(key, m)
}

/**
 * The Arabic letters of a page in words (logical order, right to left on the line), each with the
 * form its neighbours give it; recorded per font name.
 */
export function seeArabic(shown: Shown[], seen: Map<string, ArabicSeen>): void {
  const REPLACEMENT = String.fromCodePoint(0xfffd)
  // Glyphs the file maps to no letter (a 2015 page's tatweel strokes) are kept: inside a word they join both sides.
  const unmapped = (g: Shown): boolean => g.s === '' || g.s === REPLACEMENT
  const arabic = shown.filter((g) => unmapped(g) || joiningOf(g.s.codePointAt(0) ?? 0) !== null)
  const spaceGlyphs = shown.filter((g) => g.s === ' ')
  // Lines: by baseline.
  const lines: Shown[][] = []
  for (const g of [...arabic].sort((a, b) => a.y - b.y)) {
    const line = lines.find((l) => Math.abs(l[0]!.y - g.y) < g.size * 0.25)
    if (line) line.push(g)
    else lines.push([g])
  }
  const entry = (name: string): ArabicSeen => {
    let e = seen.get(name)
    if (!e) seen.set(name, (e = { forms: new Map(), ligatures: new Map(), marks: new Map(), markLigatures: new Map(), words: [] }))
    return e
  }
  // How a glyph joins the one before it (its first letter) and the one after (its last letter).
  const sides = (g: Shown): { before: Joining | 'C'; after: Joining | 'C' } => {
    if (unmapped(g)) return { before: 'C', after: 'C' }
    const cps = [...g.s].map((c) => c.codePointAt(0)!)
    return { before: joiningOf(cps[0]!) ?? 'U', after: joiningOf(cps[cps.length - 1]!) ?? 'U' }
  }
  for (const line of lines) {
    const isMark = (g: Shown): boolean => !unmapped(g) && joiningOf(g.s.codePointAt(0)!) === 'T'
    const letters = line.filter((g) => !isMark(g)).sort((a, b) => b.x + b.width - (a.x + a.width))
    for (const g of line) {
      if (!isMark(g)) continue
      const cps = [...g.s].map((c) => c.codePointAt(0)!)
      if (cps.length === 1) count(entry(g.source.name).marks, cps[0]!, glyphKey(g))
      else if (cps.every((cp) => joiningOf(cp) === 'T')) count(entry(g.source.name).markLigatures, g.s, glyphKey(g))
    }
    // Words: letters whose right edge meets the left edge of the letter before (joined or not), with
    // no space drawn between them: a headline's words a tenth of an em apart are still two (its
    // isolated ta read as an initial one, and Office drew "الإنجازات القياسية" as one word).
    const spaces = spaceGlyphs.filter((s) => Math.abs(s.y - line[0]!.y) < line[0]!.size * 0.25)
    const words: Shown[][] = []
    for (const g of letters) {
      const word = words[words.length - 1]
      const prev = word?.[word.length - 1]
      const spaced = (a: Shown): boolean => spaces.some((s) => s.x >= g.x + g.width - 0.01 && s.x < a.x)
      if (prev && Math.abs(prev.x - (g.x + g.width)) < Math.max(0.6, g.size * 0.12) && !spaced(prev)) word!.push(g)
      else words.push([g])
    }
    for (const word of words) {
      const s = word.map(sides)
      const record: WordGlyph[] = []
      word.forEach((g, i) => {
        if (unmapped(g)) {
          record.push({ key: null, glyph: glyphKey(g), x: g.x, em: g.em, size: g.size })
          return
        }
        const cps = [...g.s].map((c) => c.codePointAt(0)!)
        const joinsLeft = (t: Joining | 'C'): boolean => t === 'D' || t === 'C'
        const joinsRight = (t: Joining | 'C'): boolean => t === 'D' || t === 'R' || t === 'C'
        const prevJoins = i > 0 && joinsLeft(s[i - 1]!.after) && joinsRight(s[i]!.before)
        const nextJoins = i + 1 < word.length && joinsLeft(s[i]!.after) && joinsRight(s[i + 1]!.before)
        const form: Form = g.form ?? (prevJoins && nextJoins ? 'medi' : prevJoins ? 'fina' : nextJoins ? 'init' : 'isol')
        const e = entry(g.source.name)
        // A glyph for two or more letters (lam-alef; a font's own ligatures, as IBM Plex's in "أبوظبي").
        if (cps.length >= 2 && cps.every((cp) => joiningOf(cp) !== null && joiningOf(cp) !== 'T')) count(e.ligatures, `${g.s}|${form}`, glyphKey(g))
        else if (cps.length === 1) count(e.forms, `${cps[0]}|${form}`, glyphKey(g))
        record.push({ key: cps.length === 1 ? `${cps[0]}|${form}` : null, glyph: glyphKey(g), x: g.x, em: g.em, size: g.size })
      })
      // A word is one font's: words that mix fonts are not used for pairs.
      const name = word[0]!.source.name
      if (record.length > 1 && word.every((g) => g.source.name === name)) entry(name).words.push(record)
    }
  }
}

/** The glyph most often seen, how often, and out of how many. */
function majority(m: Map<string, number> | undefined): { glyph: string; count: number; total: number } | null {
  if (!m || !m.size) return null
  const sorted = [...m].sort((a, b) => b[1] - a[1])
  return { glyph: sorted[0]![0], count: sorted[0]![1], total: sorted.reduce((n, [, c]) => n + c, 0) }
}

/**
 * Pairs of letters the page draws with other glyphs than each letter's usual one for its form
 * (Chrome's Segoe UI draws lam-alef as a lam and an alef of their own; a font's "بي" has a ba made
 * for the ya). For each pair of letter forms, the way it is drawn most often, when that is not the
 * usual glyphs: the pair becomes one glyph drawn as the page draws it (a ligature of the two).
 */
export function drawnPairs(words: WordGlyph[][], usual: Map<string, string>): Map<string, { first: string; second: string; dx: number }> {
  const seen = new Map<string, Map<string, { first: string; second: string; dx: number; count: number }>>()
  for (const word of words)
    for (let i = 0; i + 1 < word.length; i++) {
      const a = word[i]!
      const b = word[i + 1]!
      if (!a.key || !b.key || Math.abs(a.size - b.size) > 0.01 * a.size) continue
      const pair = `${a.key}>${b.key}`
      const m = seen.get(pair) ?? new Map()
      seen.set(pair, m)
      const combo = `${a.glyph}>${b.glyph}`
      const c = m.get(combo) ?? { first: a.glyph, second: b.glyph, dx: (a.x - b.x) / a.size, count: 0 }
      c.count++
      m.set(combo, c)
    }
  const out = new Map<string, { first: string; second: string; dx: number }>()
  for (const [pair, m] of seen) {
    const [k1, k2] = pair.split('>') as [string, string]
    const plain = m.get(`${usual.get(k1)}>${usual.get(k2)}`)?.count ?? 0
    const best = [...m.values()].sort((x, y) => y.count - x.count)[0]!
    if ((best.first !== usual.get(k1) || best.second !== usual.get(k2)) && best.count > plain && best.dx > 0) out.set(pair, best)
  }
  return out
}

/**
 * How many of the page's Arabic letters the rebuilt font draws with the glyph the page drew: each
 * word replayed as Office will shape it (each letter's usual glyph for its form, pairs from the
 * pair rules, left to right). Ligatures and unmapped glyphs are not counted.
 */
export function replayed(words: WordGlyph[][], usual: Map<string, string>, pairs: Map<string, { first: string; second: string }>): { agree: number; total: number } {
  let agree = 0
  let total = 0
  for (const word of words) {
    for (let i = 0; i < word.length; ) {
      const a = word[i]!
      const b = word[i + 1]
      if (!a.key) {
        i++
        continue
      }
      const rule = b?.key ? pairs.get(`${a.key}>${b.key}`) : undefined
      if (rule) {
        total += 2
        agree += (a.glyph === rule.first ? 1 : 0) + (b!.glyph === rule.second ? 1 : 0)
        i += 2
        continue
      }
      total++
      if (a.glyph === usual.get(a.key)) agree++
      i++
    }
  }
  return { agree, total }
}

const HEAVY = /(semibold|demibold|demi|bold|black|heavy|extrabold|ultrabold)/i
/** Slanted by its name: Italic, Oblique, or a style ending in "It" ("MinionPro-It", "MyriadPro-BoldIt"; not "Explicit"). */
export const slantedName = (s: string): boolean => /italic|oblique/i.test(s) || /(^|[a-z-])It$/.test(s)
const styleOf = (name: string): string => {
  const plain = plainName(name)
  return plain.includes('-') ? plain.slice(plain.lastIndexOf('-') + 1) : plain.includes(',') ? plain.slice(plain.lastIndexOf(',') + 1) : ''
}

/** What every font of the pages shares: the glyphs seen, letters, Arabic words, space widths. */
interface Seen {
  glyphs: Map<string, { source: Source; gid: number; em: number }>
  letters: Map<string, Map<number, Map<string, number>>>
  arabic: Map<string, ArabicSeen>
  spaces: Map<string, number>
  /** The room the page leaves for each drawn space, per font (measureSpaces). */
  gaps: Map<string, number[]>
  /** Where each mark sits on the letter it is drawn on, per font (seeMarks). */
  anchors: Map<string, Map<string, Array<[number, number]>>>
  /** How much closer than their advances two letters of a word are drawn, per font (seeKerns). */
  kerns: Map<string, Map<string, number[]>>
  /** Fonts that draw Arabic-Indic digit codes as Western digits (digitshapes.ts), read when first needed. */
  western: () => WesternDigits
}

/**
 * The PDF's fonts on `pages`, rebuilt for Office, by MuPDF's name for each (StyleRun.font). Fonts
 * that cannot be rebuilt (Type 1, Type 3, no file, a licence that forbids it) are left out; so is a
 * font that fails to rebuild, alone.
 */
export function keepFonts(doc: PdfDoc, pages: number[], notes?: string[]): Map<string, KeptFont> {
  let western: WesternDigits | null = null
  const seen: Seen = {
    glyphs: new Map(),
    letters: new Map(),
    arabic: new Map(),
    spaces: new Map(),
    gaps: new Map(),
    anchors: new Map(),
    kerns: new Map(),
    western: () => {
      if (!western) {
        try {
          western = westernDrawnFonts(doc, pages)
        } catch {
          western = new Map()
        }
      }
      return western
    }
  }
  const sourcesByName = new Map<string, Source[]>()
  const cache = new Map<number, Source | null>()
  for (const index of pages) {
    let sources: Map<string, Source[]>
    try {
      sources = sourcesOf(doc, index, cache)
    } catch {
      continue
    }
    if (!sources.size) continue
    const shown = shownGlyphs(doc, index, sources, seen.spaces)
    shapeBrackets(shown, docBracketsAsRead(doc))
    for (const g of shown) {
      const key = glyphKey(g)
      if (!seen.glyphs.has(key)) seen.glyphs.set(key, { source: g.source, gid: g.gid, em: g.em })
      const list = sourcesByName.get(g.source.name) ?? []
      if (!list.includes(g.source)) sourcesByName.set(g.source.name, [...list, g.source])
      const cps = [...g.s].map((c) => c.codePointAt(0)!)
      if (cps.length === 1 && (joiningOf(cps[0]!) === null || joiningOf(cps[0]!) === 'T')) {
        const m = seen.letters.get(g.source.name) ?? new Map<number, Map<string, number>>()
        count(m, cps[0]!, key)
        seen.letters.set(g.source.name, m)
      }
    }
    seeArabic(shown, seen.arabic)
    measureSpaces(shown, seen.gaps)
    seeMarks(shown, seen.anchors)
    seeKerns(shown, seen.kerns)
  }
  const out = new Map<string, KeptFont>()
  for (const [name, sources] of sourcesByName) {
    // Licence: restricted (2), preview & print (4) and bitmap-only (0x200) fonts are not kept; nor a
    // font that may not be subset (0x100), unless the PDF's font is a subset already ("ABCDEF+").
    // A Type 3 font carries no licence: the same family's embedded file, when there is one, gives it.
    // It is a subset by nature (only the glyphs the file uses).
    const type3 = sources.every((x) => x.type3)
    const family = type3 ? [...cache.values()].filter((c): c is Source => !!c && !c.type3 && plainName(c.name) === plainName(name)) : []
    const fsType = [...sources, ...family].reduce((f, s) => f | s.fsType, 0)
    if (fsType & 0x0206 || (fsType & 0x0100 && !type3 && !/^[A-Z]{6}\+/.test(name))) {
      notes?.push(`${name}: licence (fsType ${fsType}) does not allow embedding`)
      continue
    }
    try {
      const kept = keptFont(name, sources, fsType, seen, notes)
      if (kept) out.set(name, kept)
    } catch (e) {
      notes?.push(`${name}: not rebuilt (${(e as Error).message})`)
    }
  }
  return out
}

/**
 * The font's mark positioning (GPOS mark to base) from where the page draws its marks (seeMarks):
 * each mark its own class, each letter's anchor for it where the page drew the two together (the
 * middle offset), else the mark's ink centred over the letter's at the mark's usual height. Null
 * when the page never draws a mark on its own (the font's marks stay as drawn: their own outlines).
 */
function anchorsOf(measured: Map<string, Array<[number, number]>> | undefined, rules: ArabicRules, cmap: Map<number, number>, index: Map<string, number>, outlines: OutlineGlyph[], upem: number): MarkAnchors | null {
  if (!measured || !measured.size) return null
  const median = (v: number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!
  const byPair = new Map<string, Array<[number, number]>>()
  const heights = new Map<number, number[]>()
  for (const [key, list] of measured) {
    const cut = key.lastIndexOf('>')
    const base = index.get(key.slice(0, cut))
    const cp = Number(key.slice(cut + 1))
    const mark = cmap.get(cp)
    if (base === undefined || mark === undefined || !rules.marks.has(mark)) continue
    const pair = `${base}>${mark}`
    byPair.set(pair, [...(byPair.get(pair) ?? []), ...list])
    heights.set(mark, [...(heights.get(mark) ?? []), ...list.map((o) => o[1])])
  }
  const classes = [...heights.keys()].sort((a, b) => a - b)
  if (!classes.length) return null
  const inkOf = (g: number): [number, number] | null => {
    const xs = outlines[g]!.commands.flatMap((c) => c.args.filter((_, i) => i % 2 === 0))
    return xs.length ? [Math.min(...xs), Math.max(...xs)] : null
  }
  const bases = new Map<number, Array<[number, number] | null>>()
  for (let g = 1; g < outlines.length; g++) {
    if (rules.marks.has(g) || !outlines[g]!.commands.length || outlines[g]!.advance <= 0) continue
    const ink = inkOf(g)!
    bases.set(
      g,
      classes.map((mark) => {
        const seenHere = byPair.get(`${g}>${mark}`)
        if (seenHere) return [Math.round(median(seenHere.map((o) => o[0])) * upem), Math.round(median(seenHere.map((o) => o[1])) * upem)]
        const markInk = inkOf(mark)
        if (!markInk) return null
        return [Math.round((ink[0] + ink[1]) / 2 - (markInk[0] + markInk[1]) / 2), Math.round(median(heights.get(mark)!) * upem)]
      })
    )
  }
  return { classes, bases }
}

/** One font rebuilt for Office; null when it has nothing Office may draw with it. */
function keptFont(name: string, sources: Source[], fsType: number, seen: Seen, notes?: string[]): KeptFont | null {
  const upem = sources[0]!.font?.unitsPerEm ?? 1000
  const order: string[] = []
  const index = new Map<string, number>()
  const glyphOf = (key: string): number => {
    let i = index.get(key)
    if (i === undefined) {
      i = order.length + 1
      index.set(key, i)
      order.push(key)
    }
    return i
  }
  // Glyphs made here: copies of another glyph, and pairs drawn as one.
  const copies = new Map<string, string>()
  // Letters drawn only inside ligatures, and those ligatures' letters.
  const inLigatures = new Map<number, string[]>()
  const composites = new Map<string, { first: string; second: string; dx: number }>()
  const cmap = new Map<number, number>()
  for (const [cp, m] of seen.letters.get(name) ?? []) {
    const best = majority(m)
    if (best) cmap.set(cp, glyphOf(best.glyph))
  }
  // Arabic: each letter's forms, the rules that join them, lam-alef.
  let rules: ArabicRules | null = null
  let arabicOk = false
  const arabic = seen.arabic.get(name)
  if (arabic && arabic.forms.size) {
    let clear = true
    const formGlyph = new Map<string, number>()
    const usual = new Map<string, string>()
    for (const [key, m] of arabic.forms) {
      const best = majority(m)!
      usual.set(key, best.glyph)
      formGlyph.set(key, glyphOf(best.glyph))
    }
    const base = new Map<number, number>()
    for (const key of formGlyph.keys()) {
      const cp = Number(key.split('|')[0])
      if (base.has(cp)) continue
      const g = (['isol', 'fina', 'init', 'medi'] as Form[]).map((f) => formGlyph.get(`${cp}|${f}`)).find((x) => x !== undefined)
      if (g !== undefined) base.set(cp, g)
    }
    rules = { init: new Map(), medi: new Map(), fina: new Map(), ligatures: [], markLigatures: [], marks: new Set() }
    for (const [key, g] of formGlyph) {
      const [cpText, form] = key.split('|') as [string, Form]
      const b = base.get(Number(cpText))!
      if (form !== 'isol' && g !== b) {
        const table = rules[form]
        if (table.has(b) && table.get(b) !== g) {
          clear = false
          notes?.push(`${name}: two ${form} glyphs for ${cpText}`)
        }
        table.set(b, g)
      }
    }
    for (const [cp, g] of base) cmap.set(cp, g)
    for (const [cp, m] of arabic.marks) {
      const best = majority(m)
      if (!best) continue
      const g = glyphOf(best.glyph)
      rules.marks.add(g)
      if (!cmap.has(cp)) cmap.set(cp, g)
    }
    // Two marks drawn as one glyph (Chrome's Tahoma: shadda with fatha): a ligature of the two, in
    // either order; a mark the page never draws alone gets an empty glyph to start it from.
    for (const [marks, m] of arabic.markLigatures) {
      const best = majority(m)
      if (!best) continue
      const glyph = glyphOf(best.glyph)
      const r = rules
      r.marks.add(glyph)
      const parts = [...marks].map((c) => {
        const cp = c.codePointAt(0)!
        if (!cmap.has(cp)) {
          const g = glyphOf(`empty:${cp}`)
          cmap.set(cp, g)
          r.marks.add(g)
        }
        return cmap.get(cp)!
      })
      rules.markLigatures.push({ components: parts, glyph })
      if (parts.length === 2) rules.markLigatures.push({ components: [parts[1]!, parts[0]!], glyph })
    }
    // The glyph a letter gets in a given form once the form rules have run.
    const formed = (cp: number, f: Form): number => {
      const b = base.get(cp)!
      return f === 'isol' ? b : (rules![f].get(b) ?? b)
    }
    // Ligatures: their letters, each in the glyph the form rules give it (the rules run first).
    let unreachable = 0
    for (const [key, m] of arabic.ligatures) {
      const [letters, form] = key.split('|') as [string, Form]
      const cps = [...letters].map((c) => c.codePointAt(0)!)
      // An alef the page draws only inside lam-alef (a heading's "الإ" in Tahoma) has no glyph of its
      // own: it gets a copy of the plain alef's, a glyph of its own, so "لإ" and "لا" stay two
      // ligatures (with the plain alef's glyph itself, "الإماراتي" came out "الاماراتي").
      for (const cp of cps)
        if (!base.has(cp) && ALEFS.has(cp) && base.has(0x627)) {
          const copy = `copy:${cp}`
          copies.set(copy, order[base.get(0x627)! - 1]!)
          const g = glyphOf(copy)
          base.set(cp, g)
          cmap.set(cp, g)
          notes?.push(`${name}: alef ${cp} only in a ligature, given a copy of the plain alef's glyph`)
        }
      // Any other letter the page draws only inside ligatures ("على" in Cairo has its "لى", never an
      // alef maksura alone): an empty glyph of its own, so the ligature can be reached; the runs that
      // take the font have it only inside them (fonts.ts lettersMissing), so it is never drawn alone.
      // Before, the font lacked it and every run with "على" took the stand-in (decisions §137).
      for (const cp of cps)
        if (!base.has(cp) && !ALEFS.has(cp) && joiningOf(cp) !== null && joiningOf(cp) !== 'T') {
          const g = glyphOf(`only:${cp}`)
          base.set(cp, g)
          cmap.set(cp, g)
          inLigatures.set(cp, [])
        }
      const best = majority(m)
      if (!best) continue
      if (!cps.every((cp) => base.has(cp))) {
        unreachable += best.total
        continue
      }
      for (const cp of cps) if (inLigatures.has(cp) && !inLigatures.get(cp)!.includes(letters)) inLigatures.get(cp)!.push(letters)
      const types = cps.map((cp) => joiningOf(cp)!)
      const outerPrev = form === 'fina' || form === 'medi'
      const outerNext = form === 'init' || form === 'medi'
      const components = cps.map((cp, j) => {
        const prev = j === 0 ? outerPrev : types[j - 1] === 'D' && (types[j] === 'D' || types[j] === 'R')
        const next = j === cps.length - 1 ? outerNext : types[j] === 'D' && (types[j + 1] === 'D' || types[j + 1] === 'R')
        return formed(cp, prev && next ? 'medi' : prev ? 'fina' : next ? 'init' : 'isol')
      })
      const glyph = glyphOf(best.glyph)
      const same = rules.ligatures.find((l) => l.components.length === components.length && l.components.every((c, i) => c === components[i]))
      if (same) {
        // The letters have no separate glyphs for the two forms here: the ligatures cannot be told apart.
        if (same.glyph !== glyph && form === 'isol') same.glyph = glyph
        continue
      }
      rules.ligatures.push({ components, glyph })
    }
    // Pairs drawn with glyphs of their own: one glyph each, drawn as the page draws the two. Not a
    // pair whose second letter starts a ligature (lam before alef): the pair would take its lam.
    const starts = new Set(rules.ligatures.map((l) => l.components[0]!))
    const pairs = drawnPairs(arabic.words, usual)
    for (const [pair, p] of [...pairs]) {
      const [k1, k2] = pair.split('>') as [string, string]
      const [cp1, f1] = k1.split('|') as [string, Form]
      const [cp2, f2] = k2.split('|') as [string, Form]
      const components = [formed(Number(cp1), f1), formed(Number(cp2), f2)]
      if (starts.has(components[1]!) || rules.ligatures.some((l) => l.components.length === 2 && l.components[0] === components[0] && l.components[1] === components[1])) {
        pairs.delete(pair)
        continue
      }
      const key = `pair:${p.first}>${p.second}>${Math.round(p.dx * 1000)}`
      composites.set(key, p)
      rules.ligatures.push({ components, glyph: glyphOf(key) })
    }
    // The page's letters must come out as drawn nine times in ten (words replayed with these rules),
    // else the forms were misread or the font has alternates these rules do not reach.
    const { agree, total } = replayed(arabic.words, usual, pairs)
    if (total && agree < total * 0.9) {
      clear = false
      notes?.push(`${name}: only ${agree} of ${total} Arabic letters come out as drawn`)
    }
    // Ligatures whose letters the page never draws alone cannot be reached: many of them, and the
    // font's Arabic is not used.
    const letterCount = [...arabic.forms.values()].reduce((n, m) => n + [...m.values()].reduce((a, c) => a + c, 0), 0)
    if (unreachable > letterCount * 0.05) {
      clear = false
      notes?.push(`${name}: ${unreachable} ligatures whose letters are never drawn alone`)
    }
    arabicOk = clear
    if (!arabicOk) rules = null
  }
  // Without its Arabic rules, Arabic letters are not mapped: Office takes the stand-in for them.
  if (!arabicOk) for (const cp of [...cmap.keys()]) if (joiningOf(cp) !== null) cmap.delete(cp)
  // Arabic-Indic digit codes the font draws as Western digits: the text has Western digits there
  // (digitshapes.ts), so the Western codes take those glyphs (a headline's "2024" came out in a serif).
  const indic = (d: number): number | undefined => cmap.get(0x660 + d) ?? cmap.get(0x6f0 + d)
  if (Array.from({ length: 10 }, (_, d) => d).some((d) => !cmap.has(0x30 + d) && indic(d) !== undefined)) {
    const marks = seen.western().get(name)
    if (marks) {
      for (let d = 0; d < 10; d++) if (!cmap.has(0x30 + d) && indic(d) !== undefined) cmap.set(0x30 + d, indic(d)!)
      for (const [code, mark] of [
        [0x66b, marks.decimal],
        [0x66c, marks.thousands]
      ] as const) {
        const cp = mark.codePointAt(0)
        if (cp !== undefined && cmap.has(code) && !cmap.has(cp)) cmap.set(cp, cmap.get(code)!)
      }
    }
  }
  const hasLatin = [...cmap.keys()].some((cp) => joiningOf(cp) === null && cp > 32)
  if (!hasLatin && !arabicOk) return null
  // Spaces: a subset often has none (the page moves to the next word instead), and Office measured
  // and drew the space as the empty glyph 0, half an em wide. The room the page leaves between words
  // when it is clearly wider than the font's space (word spacing), else the font's space, else a quarter em.
  const own = seen.spaces.get(name) || 0
  const gaps = [...(seen.gaps.get(name) ?? [])].sort((a, b) => a - b)
  const page = gaps.length ? gaps[Math.floor(gaps.length * 0.2)]! : 0
  const spaceEm = page > own * 1.15 ? page : own || 0.25
  const spaceGlyph = cmap.get(0x20) ?? glyphOf(`space:${spaceEm}`)
  for (const cp of [0x20, 0xa0]) if (!cmap.has(cp)) cmap.set(cp, spaceGlyph)
  // Outlines, scaled to the first font's units; widths as the page draws them.
  const outline = (key: string): { commands: PathCommand[]; em: number; cubic: boolean } | null => {
    const g = seen.glyphs.get(key)
    if (!g) return null
    const font = g.source.font!
    const k = upem / (font.unitsPerEm || 1000)
    const commands = glyphCommands(g.source, g.gid).map((c) => ({ command: c.command, args: c.args.map((v) => v * k) }))
    return { commands, em: g.em, cubic: g.source.cff }
  }
  const outlines: OutlineGlyph[] = [{ commands: [], advance: Math.round(upem / 2) }]
  const cubic: boolean[] = [false]
  for (const key of order) {
    const composite = composites.get(key)
    if (composite) {
      // The pair as one glyph: the second letter (on the left) at the origin, the first at its offset.
      const a = outline(composite.first)
      const b = outline(composite.second)
      if (!a || !b || a.cubic !== b.cubic) throw new Error(`pair ${key} has no outline`)
      const shift = composite.dx * upem
      const moved = a.commands.map((c) => ({ command: c.command, args: c.args.map((v, i) => (i % 2 === 0 ? v + shift : v)) }))
      outlines.push({ commands: [...b.commands, ...moved], advance: shift + a.em * upem })
      cubic.push(a.cubic)
      continue
    }
    const g = outline(copies.get(key) ?? key)
    if (!g) {
      // A mark's empty glyph (markLigatures), or a space.
      outlines.push({ commands: [], advance: key.startsWith('space:') ? spaceEm * upem : 0 })
      cubic.push(false)
      continue
    }
    outlines.push({ commands: g.commands, advance: g.em * upem })
    cubic.push(g.cubic)
  }
  outlines[spaceGlyph]!.advance = spaceEm * upem
  const markAnchors = arabicOk && rules ? anchorsOf(seen.anchors.get(name), rules, cmap, index, outlines, upem) : null
  // Kerning: pairs drawn closer than their advances, the middle value, where most draws agree.
  const kerning: Kern[] = []
  for (const [key, rooms] of seen.kerns.get(name) ?? []) {
    const [first, second] = key.split('>').map((k) => index.get(k))
    if (first === undefined || second === undefined || !arabicOk) continue
    const sorted = [...rooms].sort((x, y) => x - y)
    const middle = sorted[Math.floor(sorted.length / 2)]!
    if (rooms.filter((r) => Math.abs(r - middle) <= 0.01).length < rooms.length * 0.6) continue
    kerning.push({ first, second, value: Math.round(middle * upem), rtl: true })
  }
  // A letter whose outline could not be read would be a blank in Office: it is left unmapped, so its
  // runs take the stand-in (fontsFor). Spaces and format marks are empty by nature.
  for (const [cp, gi] of [...cmap]) {
    const c = String.fromCodePoint(cp)
    if (outlines[gi]!.commands.length || /\s/.test(c) || /\p{Cf}|\p{Mn}/u.test(c) || cp === 0x640) continue
    if (joiningOf(cp) !== null) continue
    cmap.delete(cp)
    notes?.push(`${name}: no outline for ${cp.toString(16)}, left to the stand-in`)
  }
  const first = sources[0]!
  const style = styleOf(name)
  const slanted = slantedName(style || plainName(name))
  const plain = plainName(name).replace(/[^\x20-\x7e]/g, '')
  const tag = createHash('sha1').update(name).update(String(order.length)).update(order.join(',')).digest('hex').slice(0, 4).toUpperCase()
  const family = `${plain.slice(0, 26)} ${tag}`
  const ttf = writeTrueType(
    {
      family,
      glyphs: outlines,
      unitsPerEm: upem,
      cmap,
      ascent: Math.round((first.ascent * upem) / 1000),
      descent: Math.round((first.descent * upem) / 1000),
      fsType,
      latin: hasLatin,
      arabic: arabicOk,
      italicAngle: slanted ? -12 : 0,
      arabicRules: arabicOk ? rules : null,
      markAnchors,
      kerning
    },
    cubic
  )
  const only = arabicOk ? new Map([...inLigatures].filter(([cp, l]) => l.length && cmap.has(cp))) : new Map<number, string[]>()
  return { name: family, ttf, fsType, latin: hasLatin, arabic: arabicOk, heavy: HEAVY.test(style || plainName(name)), slanted, letters: new Set([...cmap.keys()].filter((cp) => !only.has(cp))), ...(only.size ? { inLigatures: only } : {}) }
}
