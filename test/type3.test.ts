import { describe, expect, it } from 'vitest'
import fontkit from '@pdf-lib/fontkit'
import { openPdf } from '@engine/mupdf'
import { styledLines } from '@engine/paragraphs'
import { bracketsAsRead, readingOrder, splitAtGaps, type Placed } from '@engine/readorder'
import { pageDrawings, type Drawing, type PageDrawings } from '@engine/office/drawings'
import { fontsFor, useKeptFonts } from '@engine/office/fonts'
import { keepFonts, seeKerns, seeMarks, shapeBrackets, type KeptFont, type Shown } from '@engine/office/keepfonts'
import { scene } from '@engine/office/scene'
import { writeTrueType } from '@engine/office/truetype'
import { glyphOutline } from '@engine/office/type3'
import { modelOf } from '@engine/office/index'
import type { ParagraphBlock } from '@engine/office/model'

/**
 * Type 3 text as LibreOffice writes it (decisions §137): a font it cannot embed as TrueType (the
 * variable Cairo) becomes Type 3 glyphs (d0) that take the text's colour, which MuPDF draws itself as
 * paths (a glyph that sets its own colour it caches and draws as text).
 * Kept as text in a rebuilt font, never also as a picture; marks placed and pairs kerned as drawn.
 */

/** A one-page PDF by hand: objects in order, with their cross-reference table. */
function rawPdf(objects: string[]): Uint8Array {
  let out = '%PDF-1.7\n'
  const offsets: number[] = []
  objects.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

const stream = (body: string, dict = ''): string => `<< ${dict} /Length ${body.length} >>\nstream\n${body}\nendstream`

/**
 * "ABAB BA" in blue in a Type 3 font whose glyphs take the text's colour (d0, as LibreOffice's), at
 * 40 pt, and a green rectangle drawn as a real drawing.
 */
function type3Pdf(paint = '0 0 1 rg', colourSpaces = ''): Uint8Array {
  const widths = Array.from({ length: 35 }, (_, i) => (i === 0 ? 250 : i === 33 ? 600 : i === 34 ? 700 : 0))
  return rawPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Resources << /Font << /F1 4 0 R >> ${colourSpaces} >> /Contents 5 0 R >>`,
    `<< /Type /Font /Subtype /Type3 /Name /T3Sample /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /A 6 0 R /B 7 0 R /space 8 0 R >> /Encoding << /Type /Encoding /Differences [32 /space 65 /A /B] >> /FirstChar 32 /LastChar 66 /Widths [${widths.join(' ')}] /Resources << >> >>`,
    stream(`${paint} BT /F1 40 Tf 20 100 Td (ABAB BA) Tj ET 0 1 0 rg 300 20 50 30 re f`),
    stream('600 0 d0 q 10 0 0 10 0 0 cm 10 0 m 50 0 l 50 70 l 10 70 l h f Q'),
    stream('700 0 d0 100 0 m 600 0 l 350 700 l h f'),
    stream('250 0 d0')
  ])
}

describe('Type 3 text (LibreOffice)', () => {
  it('reads a Type 3 glyph procedure as an outline in thousandths of an em', () => {
    const commands = glyphOutline('600 0 d0 0 0 1 rg q 10 0 0 10 0 0 cm 10 0 m 50 0 l 50 70 l 10 70 l h f Q', [0.001, 0, 0, 0.001, 0, 0])!
    expect(commands).not.toBeNull()
    const points = commands.filter((c) => c.args.length).map((c) => [c.args[c.args.length - 2]!, c.args[c.args.length - 1]!])
    expect(Math.min(...points.map((p) => p[0]!))).toBeCloseTo(100)
    expect(Math.max(...points.map((p) => p[0]!))).toBeCloseTo(500)
    expect(Math.max(...points.map((p) => p[1]!))).toBeCloseTo(700)
    // Something it cannot draw as one outline (a stroke) is not read.
    expect(glyphOutline('500 0 d0 0 0 m 100 100 l S', [0.001, 0, 0, 0.001, 0, 0])).toBeNull()
  })

  it('rebuilds a Type 3 font as TrueType with the outlines and widths the page draws', () => {
    const kept = [...keepFonts(openPdf(type3Pdf()), [0]).values()]
    expect(kept.length).toBe(1)
    const k = kept[0]!
    expect(k.letters.has(0x41) && k.letters.has(0x42)).toBe(true)
    const font = fontkit.create(Buffer.from(k.ttf))
    const a = font.glyphForCodePoint(0x41)
    expect(a.advanceWidth).toBe(600)
    expect(Math.round(a.path.bbox.minX)).toBe(100)
    expect(Math.round(a.path.bbox.maxY)).toBe(700)
    // The space is the room the page leaves (a Type 3 font's code 32 is not trusted).
    expect(font.glyphForCodePoint(0x20).advanceWidth).toBe(250)
  })

  it('leaves the glyphs MuPDF draws as paths out of the drawings, keeping real drawings', () => {
    const d = pageDrawings(openPdf(type3Pdf()), 0)
    expect(d.drawings.some((x) => x.fill && x.fill.colour[2] > 0.9 && x.fill.colour[0] < 0.1)).toBe(false)
    expect(d.drawings.some((x) => x.fill && x.fill.colour[1] > 0.9 && x.fill.colour[0] < 0.1)).toBe(true)
  })

  it('reads the text in the colour its glyphs are drawn in', () => {
    const lines = styledLines(openPdf(type3Pdf()), 0, { reading: true })
    const line = lines.find((l) => l.text.includes('ABAB'))!
    expect(line.text).toBe('ABAB BA')
    expect(line.colour[2]).toBeGreaterThan(0.9)
    expect(line.colour[0]).toBeLessThan(0.1)
  })

  it('reads a separation ink at full strength as the ink, not as white', () => {
    // A newspaper's "Black" plate: tint 1 is full ink (a grey of 1 would be white).
    const black = '/ColorSpace << /CS0 [/Separation /Black /DeviceCMYK << /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 0 0 1] /N 1 >>] >>'
    const line = styledLines(openPdf(type3Pdf('/CS0 cs 1 scn', black)), 0, { reading: true }).find((l) => l.text.includes('ABAB'))!
    expect(Math.max(...line.colour)).toBeLessThan(0.3)
  })
})

/** A drawn glyph of a font named `name` (only what seeMarks, seeKerns and shapeBrackets read). */
const shown = (name: string, gid: number, s: string, x: number, width: number, y = 100, size = 20): Shown =>
  ({ source: { name, data: new Uint8Array(10) }, gid, s, x, y, width, em: width / size, size }) as unknown as Shown

describe('Marks, kerning and brackets as drawn', () => {
  it('ties a mark drawn on its own to the letter it lies over, with its offset', () => {
    const anchors = new Map<string, Map<string, Array<[number, number]>>>()
    // The mark comes just before its letter (LibreOffice), moved into place: 3 right, 2 up of the ya's origin.
    seeMarks([shown('F', 1, 'ا', 80, 10), shown('F', 7, 'ً', 63, 0, 98), shown('F', 2, 'ي', 60, 14), shown('F', 3, 'ع', 40, 20)], anchors)
    const got = anchors.get('F')!
    expect([...got.keys()]).toEqual(['F#10#2>1611'])
    const [dx, dy] = got.get('F#10#2>1611')![0]!
    expect(dx).toBeCloseTo(3 / 20)
    expect(dy).toBeCloseTo(2 / 20)
  })

  it("measures Arabic letters of a word drawn closer than their advances, the right one first", () => {
    const kerns = new Map<string, Map<string, number[]>>()
    // "في": the ya at 40 (24 wide) and the fa 6 points into its room; then a word gap that is no kerning.
    seeKerns([shown('F', 5, 'ي', 40, 24), shown('F', 6, 'ف', 58, 16), shown('F', 7, 'ك', 10, 20)], kerns)
    const got = kerns.get('F')!
    expect([...got.keys()]).toEqual(['F#10#6>F#10#5'])
    expect(got.get('F#10#6>F#10#5')![0]).toBeCloseTo(-6 / 20)
  })

  it('names brackets by the shape drawn where the file names them as read', () => {
    // "(البطاقات)" right to left: the glyph at the right is named "(" (as read), shaped ")".
    const line = [shown('F', 1, ')', 10, 5), shown('F', 2, 'ب', 15, 10), shown('F', 3, 'ا', 25, 5), shown('F', 4, '(', 30, 5)]
    shapeBrackets(line)
    expect(line[0]!.s).toBe('(')
    expect(line[3]!.s).toBe(')')
    // A page without a pair follows the file.
    const lone = [shown('G', 1, '«', 40, 8), shown('G', 2, 'ب', 10, 20), shown('G', 3, 'ا', 30, 8)]
    shapeBrackets(lone, true)
    expect(lone[0]!.s).toBe('»')
    const kept = [shown('H', 1, '«', 40, 8), shown('H', 2, 'ب', 10, 20), shown('H', 3, 'ا', 30, 8)]
    shapeBrackets(kept, false)
    expect(kept[0]!.s).toBe('«')
  })

  it('writes mark positioning and kerning the way Office reads them', () => {
    const square = (x0: number, x1: number, y0: number, y1: number) => [
      { command: 'moveTo' as const, args: [x0, y0] },
      { command: 'lineTo' as const, args: [x1, y0] },
      { command: 'lineTo' as const, args: [x1, y1] },
      { command: 'lineTo' as const, args: [x0, y1] },
      { command: 'closePath' as const, args: [] }
    ]
    const ttf = writeTrueType(
      {
        family: 'Test 0001',
        glyphs: [
          { commands: [], advance: 500 },
          { commands: square(0, 500, 0, 500), advance: 500 },
          { commands: square(0, 100, 0, 100), advance: 0 }
        ],
        unitsPerEm: 1000,
        cmap: new Map([
          [0x62f, 1],
          [0x64e, 2]
        ]),
        ascent: 800,
        descent: -200,
        fsType: 0,
        latin: false,
        arabic: true,
        italicAngle: 0,
        arabicRules: { init: new Map(), medi: new Map(), fina: new Map(), ligatures: [], markLigatures: [], marks: new Set([2]) },
        markAnchors: { classes: [2], bases: new Map([[1, [[250, 600]]]]) },
        kerning: [{ first: 1, second: 1, value: -100, rtl: true }]
      },
      [false, false, false]
    )
    const font = fontkit.create(Buffer.from(ttf))
    // Dal (it joins only to the right): two isolated dals, the pair 100 units closer.
    const run = font.layout('دد')
    expect(run.positions.reduce((n, p) => n + p.xAdvance, 0)).toBe(900)
    const marked = font.layout('دَ')
    const mark = marked.glyphs.findIndex((g) => g.id === 2)
    expect(marked.positions[mark]!.yOffset).toBe(600)
  })
})

describe('Lines, brackets and pictures', () => {
  const glyph = (c: string, x: number, width: number, y: number, size = 20): Placed & { origin: [number, number] } => ({ c, width, box: [x, y - size * 0.8, x + width, y + size * 0.2], size, origin: [x, y] })

  it('cuts a line where the baseline steps across a gap: a badge beside a name', () => {
    // "1" in its badge (3 points higher) 16 points right of the name: two things, not one line.
    const name = [glyph('ة', 100, 12, 176), glyph('ر', 112, 7, 176), glyph('ا', 119, 7, 176), glyph('س', 126, 18, 176)]
    const pieces = splitAtGaps([...name, glyph('1', 160, 5, 173, 13)])
    expect(pieces.length).toBe(2)
    // One baseline, one word gap: one line.
    expect(splitAtGaps([...name, glyph('و', 160, 8, 176)]).length).toBe(1)
  })

  it('reads brackets as the file names them, and a line without a pair as its page does', () => {
    const rtl = (chars: Array<[string, number]>): Array<Array<Placed>> => chars.map(([c, x]) => [{ c, width: 8, box: [x, 90, x + 8, 110] as [number, number, number, number], size: 20 }])
    // As read: the left bracket of the pair is named ")".
    expect(bracketsAsRead(rtl([[')', 10], ['ب', 20], ['ت', 30], ['(', 40]]))).toBe(true)
    expect(bracketsAsRead(rtl([['(', 10], ['ب', 20], ['ت', 30], [')', 40]]))).toBe(false)
    expect(bracketsAsRead(rtl([['«', 10], ['ب', 20], ['ت', 30]]))).toBeNull()
    // A lone « at the right of an Arabic line: kept as named on a page that names brackets as read.
    const lone = rtl([['ب', 10], ['ت', 20], ['«', 30]])
    expect(readingOrder(lone, true).glyphs.map((g) => g.c).join('')).toBe('«تب')
    expect(readingOrder(lone, false).glyphs.map((g) => g.c).join('')).toBe('»تب')
  })

  it('puts a picture painted between the parts of a piece of art into it, under the parts after it', () => {
    const rect = (call: number, box: [number, number, number, number]): Drawing => ({ call, needs: [], kind: 'path', box, fill: { colour: [1, 1, 1], alpha: 1 }, stroke: null, evenOdd: false, ops: Array.from({ length: 40 }, () => ({ op: 'L' as const, x: box[0], y: box[1] })), complex: true })
    // Two cards side by side drawn as one piece of art; the second card's shadow (a picture) painted just
    // before it, reaching past the art.
    const d: PageDrawings = {
      drawings: [rect(1, [10, 10, 100, 200]), rect(3, [101, 10, 200, 200])],
      others: [{ call: 2, needs: [], kind: 'image', box: [99, 12, 202, 203], pixels: 100 }]
    }
    const s = scene(d, [], 400, 300)
    expect(s.images.length).toBe(0)
    expect(s.art.length).toBe(1)
    expect(s.art[0]!.calls).toEqual([1, 2, 3])
  })

  it('gives a run the kept font when a letter it has only inside a ligature is inside one', () => {
    const k: KeptFont = { name: 'Kept 0002', ttf: new Uint8Array(), fsType: 0, latin: false, arabic: true, heavy: false, slanted: false, letters: new Set([...'علي '].map((c) => c.codePointAt(0)!)), inLigatures: new Map([[0x649, ['لى']]]) }
    useKeptFonts(new Map([['ABCDEF+NoSuchFamilyAnywhere', k]]))
    try {
      const run = (text: string): ReturnType<typeof fontsFor> => fontsFor({ family: 'NoSuchFamilyAnywhere', kind: 'sans', font: 'ABCDEF+NoSuchFamilyAnywhere', text })
      expect(run('على علي').arabic).toBe('Kept 0002')
      // Alone (after ya, no "لى"), it would be drawn from another font: the run takes the stand-in.
      expect(run('عيى').arabic).not.toBe('Kept 0002')
    } finally {
      useKeptFonts(null)
    }
  })
})

describe('Flowing Word: what sat on a dark card', () => {
  /** A 16 × 16 RGB picture, as hex: one colour, or a black and white chequer. */
  const picture = (chequer: boolean): string => {
    let hex = ''
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) hex += chequer ? ((x + y) % 2 ? 'ffffff' : '000000') : '1a262b'
    return stream(hex + '>', '/Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode')
  }
  // A card's shadow (one soft colour) under its dark card with white text; a detailed picture under
  // another card; pale text on the white page.
  const pdf = (): Uint8Array =>
    rawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /Font << /F2 4 0 R >> /XObject << /Im1 6 0 R /Im2 7 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      stream(
        'q 210 0 0 80 20 180 cm /Im1 Do Q 0.1 0.15 0.17 rg 25 185 200 70 re f 1 1 1 rg BT /F2 18 Tf 40 210 Td (Shadow card) Tj ET ' +
          'q 120 0 0 80 260 180 cm /Im2 Do Q 0.1 0.15 0.17 rg 262 182 116 76 re f ' +
          '0.9 0.9 0.9 rg BT /F2 14 Tf 40 60 Td (Pale note) Tj ET'
      ),
      picture(false),
      picture(true)
    ])
  const model = (): ReturnType<typeof modelOf> => modelOf(pdf(), { removeTatweel: false, digits: 'keep' })
  const paragraph = (m: ReturnType<typeof modelOf>, text: string): ParagraphBlock => m.pages[0]!.blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph' && b.runs.map((r) => r.text).join('').includes(text))!

  it('leaves out a shadow painted under a card, and keeps a detailed picture a card covers', () => {
    const pictures = model().pages[0]!.blocks.filter((b) => b.kind === 'picture')
    expect(pictures.length).toBe(1)
    expect(pictures[0]!.box[0]).toBeGreaterThan(250)
  })

  it('gives white text on a dark card the card colour, and leaves pale text on the page alone', () => {
    const m = model()
    const card = paragraph(m, 'Shadow card').runs[0]!.colour
    expect(card[0]).toBeLessThan(0.2)
    expect(card[2]).toBeLessThan(0.25)
    expect(paragraph(m, 'Pale note').runs[0]!.colour[0]).toBeGreaterThan(0.85)
  })
})
