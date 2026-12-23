import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument } from 'pdf-lib'
import { embedFace } from '@engine/fonts'
import { borrowed, mupdf, openPdf } from '@engine/mupdf'
import { exportOffice } from '@engine/office'
import { withEmbedSetting } from '@engine/office/docx'
import { fontsFor, installedFamily, useKeptFonts } from '@engine/office/fonts'
import { drawnPairs, keepFonts, replayed, seacOf, seeArabic, slantedName, type ArabicSeen, type KeptFont, type Shown } from '@engine/office/keepfonts'
import { eotOf, writeTrueType, type PathCommand } from '@engine/office/truetype'
import { systemFonts } from '@engine/systemFonts'
import { readTables, sfnt, W } from '@engine/webfont'

/**
 * Keep original fonts (decisions §135): the PDF's fonts rebuilt as TrueType and embedded in Word
 * and PowerPoint, Arabic joining as printed.
 */

const BASE = { removeTatweel: true, digits: 'keep' as const, pageBreaks: false, pictureFolder: 'pictures' }
const ARABIC_LINES = ['على الطاولة كتاب', 'محمد بن زايد يستقل قطار الاتحاد من أبوظبي إلى دبي', 'مرحبا بالعالم', 'سلام لكم في الإمارات', 'فجر جديد']

/** Arabic lines in IBM Plex Sans Arabic and a Latin line in Noto Sans, drawn shaped by pdf-lib. */
async function mixedPdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const arabic = await embedFace(pdf, 'arabic')
  const latin = await embedFace(pdf, 'latin')
  const page = pdf.addPage([500, 400])
  ARABIC_LINES.forEach((line, i) => page.drawText(line, { x: 470 - arabic.widthOfTextAtSize(line, 20), y: 340 - i * 40, size: 20, font: arabic }))
  page.drawText('The quick brown fox jumps over the lazy dog', { x: 30, y: 120, size: 14, font: latin })
  return new Uint8Array(await pdf.save())
}

const plex = (): ReturnType<typeof fontkit.create> => fontkit.create(readFileSync(join(__dirname, '..', 'resources', 'fonts', 'IBMPlexSansArabic-Regular.ttf')))

describe('Keep original fonts', () => {
  // A font installed on this PC is named, not embedded: the test page's own two count as not installed.
  beforeAll(() => {
    // On a busy PC Windows may not answer in time; the list is then asked for again, not kept. Only
    // the kept one (the same object twice) is what the conversion will use.
    let fonts = systemFonts()
    for (let i = 0; i < 5 && systemFonts() !== fonts; i++) fonts = systemFonts()
    for (const [key, f] of [...fonts]) if (/^(IBM Plex Sans Arabic|Noto Sans)\b/i.test(f.family)) fonts.delete(key)
  })

  it('rebuilds an Arabic subset whose letters join as the PDF drew them', async () => {
    const kept = keepFonts(openPdf(await mixedPdf()), [0])
    const arabic = [...kept.values()].find((k) => k.arabic)!
    expect(arabic).toBeDefined()
    const rebuilt = fontkit.create(Buffer.from(arabic.ttf))
    // Every word shaped by the rebuilt font gives the glyphs the original font gives it: same count
    // (lam-alef is one glyph), same outlines (boxes within a unit or two).
    for (const word of ARABIC_LINES.join(' ').split(' ')) {
      // A fresh copy for each word: fontkit's shaping of one font object changes after earlier layouts.
      const want = plex().layout(word).glyphs
      const got = rebuilt.layout(word).glyphs
      expect(got.map((g) => g.id).includes(0), word).toBe(false)
      expect(got.length, word).toBe(want.length)
      got.forEach((g, i) => {
        // The outlines' own bounds (fontkit's glyph.bbox for IBM Plex changes with what was laid out before).
        const a = want[i]!.path.bbox
        const b = g.path.bbox
        expect(Math.abs(a.minX - b.minX) + Math.abs(a.maxX - b.maxX) + Math.abs(a.minY - b.minY) + Math.abs(a.maxY - b.maxY), `${word} glyph ${i}`).toBeLessThan(4)
      })
    }
  })

  it('leaves a ligature whose letters the page never draws alone to the next font, not to an invisible glyph', async () => {
    const pdf = await PDFDocument.create()
    const font = await embedFace(pdf, 'arabic')
    const page = pdf.addPage([500, 200])
    // "في" is one glyph in IBM Plex, and no other fa is drawn: fa has no glyph of its own to map.
    for (const [i, line] of ['سلام لكم في الإمارات', 'مرحبا بالعالم من دبي'].entries()) page.drawText(line, { x: 470 - font.widthOfTextAtSize(line, 20), y: 150 - i * 40, size: 20, font })
    const kept = keepFonts(openPdf(new Uint8Array(await pdf.save())), [0])
    // Fa is not mapped (Office takes it from the next font; with many such ligatures the font's whole Arabic is).
    expect([...kept.values()].some((k) => k.letters.has(0x641))).toBe(false)
  })

  it('keeps the Latin font with a Unicode map and the widths the page drew', async () => {
    const kept = keepFonts(openPdf(await mixedPdf()), [0])
    const latin = [...kept.values()].find((k) => k.latin && !k.arabic)!
    expect(latin.name).toMatch(/^NotoSans.* [0-9A-F]{4}$/)
    const font = fontkit.create(Buffer.from(latin.ttf))
    const noto = fontkit.create(readFileSync(join(__dirname, '..', 'resources', 'fonts', 'NotoSans-Regular.ttf')))
    const text = 'quick brown fox'
    const scale = font.unitsPerEm / noto.unitsPerEm
    expect(font.layout(text).advanceWidth).toBeCloseTo(noto.layout(text, { kern: false, liga: false }).advanceWidth * scale, -1)
  })

  it('turns cubic outlines into quadratics that stay on the curve', () => {
    // A circle of radius 400 in four cubics (as CFF draws one).
    const k = 0.5523 * 400
    const commands: PathCommand[] = [
      { command: 'moveTo', args: [500, 100] },
      { command: 'bezierCurveTo', args: [500 + k, 100, 900, 500 - k, 900, 500] },
      { command: 'bezierCurveTo', args: [900, 500 + k, 500 + k, 900, 500, 900] },
      { command: 'bezierCurveTo', args: [500 - k, 900, 100, 500 + k, 100, 500] },
      { command: 'bezierCurveTo', args: [100, 500 - k, 500 - k, 100, 500, 100] },
      { command: 'closePath', args: [] }
    ]
    const ttf = writeTrueType(
      { family: 'Test Circle', glyphs: [{ commands: [], advance: 500 }, { commands, advance: 1000 }], unitsPerEm: 1000, cmap: new Map([[0x4f, 1]]), ascent: 800, descent: -200, fsType: 0, latin: true, arabic: false, italicAngle: 0 },
      [false, true]
    )
    const font = fontkit.create(Buffer.from(ttf))
    const glyph = font.glyphForCodePoint(0x4f)
    const path = (glyph.path as unknown as { commands: PathCommand[] }).commands
    expect(path.some((c) => c.command === 'bezierCurveTo')).toBe(false)
    // Every on-curve point lies on the circle (within a unit).
    for (const c of path) {
      if (c.command === 'closePath') continue
      const [x, y] = c.args.slice(-2) as [number, number]
      expect(Math.abs(Math.hypot(x - 500, y - 500) - 400)).toBeLessThan(1.5)
    }
    expect(glyph.advanceWidth).toBe(1000)
    // The EOT PowerPoint reads: version 0x00020001, magic 0x504C, the font last.
    const eot = eotOf(ttf, 'Test Circle', 0)
    const view = new DataView(eot.buffer)
    expect(view.getUint32(0, true)).toBe(eot.length)
    expect(view.getUint32(8, true)).toBe(0x00020001)
    expect(view.getUint16(34, true)).toBe(0x504c)
    expect([...eot.subarray(eot.length - ttf.length)]).toEqual([...ttf])
  })

  it('leaves out a font whose licence forbids embedding', async () => {
    const bytes = await mixedPdf()
    // The Latin font given an OS/2 table saying fsType 2 (restricted licence); pdf-lib's subsets have none.
    const doc = openPdf(bytes)
    let patched = 0
    for (let n = 1; n < doc.countObjects(); n++) {
      const o = doc.newIndirect(n).resolve()
      if (!o.isDictionary() || !o.get('FontFile2').isStream() || !/NotoSans/.test(o.get('FontName').toString())) continue
      const file = o.get('FontFile2')
      const tables = readTables(new Uint8Array(file.readStream().asUint8Array()))!
      tables.set('OS/2', new W().u16(1).i16(500).u16(400).u16(5).u16(2).zeros(68).done())
      file.writeStream(sfnt(tables, 0x00010000))
      patched++
    }
    expect(patched).toBe(1)
    const notes: string[] = []
    const kept = keepFonts(doc, [0], notes)
    expect([...kept.keys()].some((k) => /NotoSans/.test(k))).toBe(false)
    expect([...kept.values()].some((k) => k.arabic)).toBe(true)
    expect(notes.join('\n')).toMatch(/NotoSans.*licence/)
  })

  it('embeds the fonts in Word (obfuscated) and PowerPoint (EOT), and names them on the runs', async () => {
    const bytes = await mixedPdf()
    const word = await JSZip.loadAsync((await exportOffice(bytes, { ...BASE, format: 'docx', layout: 'exact', keepFonts: true })).bytes)
    const table = await word.file('word/fontTable.xml')!.async('string')
    const keys = table
      .split('<w:font ')
      .map((f) => f.match(/^w:name="([^"]+)"[\s\S]*?r:id="(rId\d+)"[^>]*w:fontKey="\{([0-9A-F-]+)\}"|^w:name="([^"]+)"[\s\S]*?w:fontKey="\{([0-9A-F-]+)\}"[^>]*r:id="(rId\d+)"/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => (m[1] ? [m[0], m[1], m[3]!, m[2]!] : [m[0], m[4]!, m[5]!, m[6]!]))
    expect(keys.length).toBeGreaterThanOrEqual(2)
    expect(await word.file('word/settings.xml')!.async('string')).toContain('<w:embedTrueTypeFonts/>')
    const rels = await word.file('word/_rels/fontTable.xml.rels')!.async('string')
    const document = await word.file('word/document.xml')!.async('string')
    for (const [, name, key, rid] of keys) {
      const target = rels.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`))?.[1] ?? rels.match(new RegExp(`Target="([^"]+)"[^>]*Id="${rid}"`))?.[1]
      const odttf = await word.file(`word/${target}`)!.async('uint8array')
      // Undo the obfuscation: the first 32 bytes XOR the key's bytes, reversed.
      const guid = key!.replace(/-/g, '').match(/../g)!.map((h) => parseInt(h, 16)).reverse()
      const ttf = odttf.map((b, i) => (i < 32 ? b ^ guid[i % 16]! : b))
      expect(new DataView(ttf.buffer).getUint32(0)).toBe(0x00010000)
      expect(fontkit.create(Buffer.from(ttf)).familyName).toBe(name)
      expect(document).toContain(`"${name}"`)
    }
    const deck = await JSZip.loadAsync((await exportOffice(bytes, { ...BASE, format: 'pptx', layout: 'exact', keepFonts: true })).bytes)
    const pres = await deck.file('ppt/presentation.xml')!.async('string')
    expect(pres).toMatch(/<p:presentation[^>]* embedTrueTypeFonts="1"/)
    const listed = [...pres.matchAll(/<p:font typeface="([^"]+)" charset="(-?\d+)"\/>/g)]
    expect(listed.length).toBeGreaterThanOrEqual(2)
    // charset is a signed byte: Arabic is -78, never 178 (PowerPoint called that file corrupt).
    expect(listed.every(([, , c]) => Number(c) >= -128 && Number(c) <= 127)).toBe(true)
    const slide = await deck.file('ppt/slides/slide1.xml')!.async('string')
    for (const [, name] of listed) expect(slide).toContain(`typeface="${name}"`)
    expect(Object.keys(deck.files).filter((n) => n.endsWith('.fntdata'))).toHaveLength(listed.length)
    expect(await deck.file('[Content_Types].xml')!.async('string')).toContain('Extension="fntdata"')
    // Without the option, nothing is embedded.
    const plain = await JSZip.loadAsync((await exportOffice(bytes, { ...BASE, format: 'docx', layout: 'exact' })).bytes)
    expect(Object.keys(plain.files).some((n) => n.startsWith('word/fonts/'))).toBe(false)
  })

  // --- QA fixes (§135) ---

  it('keeps a Type0 font by the name MuPDF gives it: its descendant, cut to 31 characters', async () => {
    const doc = openPdf(await mixedPdf())
    const long = 'ABCDEF+ExampleLongStyleSerifPrintFace-Regular'
    for (let n = 1; n < doc.countObjects(); n++) {
      const o = doc.newIndirect(n).resolve()
      if (!o.isDictionary() || !/NotoSans/.test(o.get('BaseFont').toString())) continue
      // The Type0 font says "-Identity-H"; its descendant has the plain name (as a magazine page has).
      o.put('BaseFont', doc.newName(o.get('Subtype').asName() === 'Type0' ? `${long}-Identity-H` : long))
    }
    const kept = keepFonts(doc, [0])
    const key = long.slice(0, 31)
    expect(kept.has(key)).toBe(true)
    expect(kept.get(key)!.latin).toBe(true)
  })

  it('maps Western digits to the glyphs of Arabic-Indic codes a font draws as Western digits', async () => {
    const pdf = await PDFDocument.create()
    const latin = await embedFace(pdf, 'latin')
    pdf.addPage([400, 200]).drawText('Year 2024 and 1987', { x: 30, y: 120, size: 14, font: latin })
    const doc = openPdf(new Uint8Array(await pdf.save()))
    // The digits' codes read as Arabic-Indic (U+0660…), drawn Western: a newspaper's headline digits.
    for (let n = 1; n < doc.countObjects(); n++) {
      const o = doc.newIndirect(n).resolve()
      if (!o.isDictionary() || !o.get('ToUnicode').isStream()) continue
      const cmap = o.get('ToUnicode').readStream().asString()
      o.get('ToUnicode').writeStream(new TextEncoder().encode(cmap.replace(/(<[0-9a-f]{4}> )<003([0-9])>/gi, '$1<066$2>')))
    }
    const kept = [...keepFonts(doc, [0]).values()][0]!
    const font = fontkit.create(Buffer.from(kept.ttf))
    for (const d of [0, 1, 2, 4, 7, 8, 9]) {
      expect(font.glyphForCodePoint(0x30 + d).id, String(d)).not.toBe(0)
      expect(font.glyphForCodePoint(0x30 + d).id).toBe(font.glyphForCodePoint(0x660 + d).id)
    }
    expect(kept.letters.has(0x32)).toBe(true)
  })

  it('gives a run the kept font only for scripts whose letters the font has all of', () => {
    const k: KeptFont = { name: 'Kept 0001', ttf: new Uint8Array(), fsType: 0, latin: true, arabic: true, heavy: false, slanted: false, letters: new Set([...'abcdef 0123', ...'سلام'].map((c) => c.codePointAt(0)!)) }
    useKeptFonts(new Map([['ABCDEF+NoSuchFamilyAnywhere', k]]))
    try {
      const run = (text: string, family = 'NoSuchFamilyAnywhere'): ReturnType<typeof fontsFor> => fontsFor({ family, kind: 'sans', font: 'ABCDEF+NoSuchFamilyAnywhere', text })
      expect(run('bad cafe').latin).toBe('Kept 0001')
      // "x" is not in the font: Office would draw it alone in another face; the run takes the stand-in.
      expect(run('bad fax').latin).not.toBe('Kept 0001')
      expect(run('سلام').arabic).toBe('Kept 0001')
      // An Arabic run draws its digits in its Arabic font: a digit the font lacks counts for Arabic too.
      expect(run('سلام 2024').arabic).not.toBe('Kept 0001')
      expect(run('سلام 2023').arabic).toBe('Kept 0001')
      // Arabic in a family this PC has (Tahoma, every Windows) is left to the real font.
      if (installedFamily('Tahoma')?.arabic) expect(run('سلام', 'Tahoma').arabic).not.toBe('Kept 0001')
    } finally {
      useKeptFonts(null)
    }
  })

  it('keeps hamza on an alef the page draws only inside lam-alef', async () => {
    const pdf = await PDFDocument.create()
    const font = await embedFace(pdf, 'arabic')
    const page = pdf.addPage([500, 200])
    // "لإ" (in "الإمارات", "الإنجازات") and "لا" both drawn; إ never drawn alone.
    const lines = ['الإمارات العربية', 'لا يوجد كتاب', 'سلام على الإنجازات']
    lines.forEach((line, i) => page.drawText(line, { x: 470 - font.widthOfTextAtSize(line, 20), y: 150 - i * 40, size: 20, font }))
    const notes: string[] = []
    const kept = [...keepFonts(openPdf(new Uint8Array(await pdf.save())), [0], notes).values()].find((k) => k.arabic)!
    expect(notes.join('\n')).toMatch(/alef 1573 only in a ligature/)
    const rebuilt = fontkit.create(Buffer.from(kept.ttf))
    for (const word of ['الإمارات', 'الإنجازات', 'لا']) {
      const want = plex().layout(word).glyphs
      const got = rebuilt.layout(word).glyphs
      expect(got.length, word).toBe(want.length)
      got.forEach((g, i) => {
        const a = want[i]!.path.bbox
        const b = g.path.bbox
        // لإ has its hamza below: with the plain alef's glyph id it came out as لا (its box ends higher).
        expect(Math.abs(a.minX - b.minX) + Math.abs(a.maxX - b.maxX) + Math.abs(a.minY - b.minY) + Math.abs(a.maxY - b.maxY), `${word} glyph ${i}`).toBeLessThan(4)
      })
    }
  })

  it('turns a pair of letters drawn with glyphs of their own into one glyph (Segoe UI lam-alef)', () => {
    const usual = new Map([
      ['1604|init', 'lam-init'],
      ['1575|fina', 'alef-fina'],
      ['1605|init', 'meem-init']
    ])
    const at = (key: string, glyph: string, x: number): { key: string; glyph: string; x: number; em: number; size: number } => ({ key, glyph, x, em: 0.3, size: 10 })
    // "لا" drawn three times as a special lam and alef; lam before meem as usual.
    const words = [0, 1, 2].map(() => [at('1604|init', 'lam-special', 10), at('1575|fina', 'alef-special', 7)])
    words.push([at('1605|init', 'meem-init', 20), at('1575|fina', 'alef-fina', 17)])
    const pairs = drawnPairs(words, usual)
    expect([...pairs.keys()]).toEqual(['1604|init>1575|fina'])
    const p = pairs.get('1604|init>1575|fina')!
    expect([p.first, p.second]).toEqual(['lam-special', 'alef-special'])
    expect(p.dx).toBeCloseTo(0.3)
    // Replayed with the pair rule, every letter comes out as drawn; without it, six of eight do not.
    expect(replayed(words, usual, pairs)).toEqual({ agree: 8, total: 8 })
    expect(replayed(words, usual, new Map())).toEqual({ agree: 2, total: 8 })
  })

  it('skips a font that cannot be read and keeps the rest; the export still works', async () => {
    const bytes = await mixedPdf()
    const doc = openPdf(bytes)
    for (let n = 1; n < doc.countObjects(); n++) {
      const o = doc.newIndirect(n).resolve()
      if (o.isDictionary() && o.get('FontFile2').isStream() && /NotoSans/.test(o.get('FontName').toString())) o.get('FontFile2').writeStream(new TextEncoder().encode('not a font at all'))
    }
    const kept = keepFonts(doc, [0])
    expect([...kept.keys()].some((k) => /NotoSans/.test(k))).toBe(false)
    expect([...kept.values()].some((k) => k.arabic)).toBe(true)
    const broken = new Uint8Array(doc.saveToBuffer('').asUint8Array())
    const word = await exportOffice(broken, { ...BASE, format: 'docx', layout: 'exact', keepFonts: true })
    expect(word.bytes.length).toBeGreaterThan(1000)
  })

  it('gives every kept font a space (subsets often have none) as wide as its own', async () => {
    const pdf = await PDFDocument.create()
    const latin = await embedFace(pdf, 'latin')
    const page = pdf.addPage([400, 200])
    // Words drawn one by one, a plain space apart: the subset has no space glyph.
    let x = 30
    for (const w of ['quick', 'brown', 'fox']) {
      page.drawText(w, { x, y: 120, size: 14, font: latin })
      x += latin.widthOfTextAtSize(`${w} `, 14)
    }
    const kept = [...keepFonts(openPdf(new Uint8Array(await pdf.save())), [0]).values()][0]!
    const font = fontkit.create(Buffer.from(kept.ttf))
    for (const cp of [0x20, 0xa0]) {
      const g = font.glyphForCodePoint(cp)
      expect(g.id, cp.toString(16)).not.toBe(0)
      expect(g.advanceWidth / font.unitsPerEm).toBeGreaterThan(0.15)
      expect(g.advanceWidth / font.unitsPerEm).toBeLessThan(0.4)
    }
  })

  it('keeps a no-subsetting font only when the PDF has subset it already', async () => {
    const run = async (name: string): Promise<{ kept: boolean; notes: string }> => {
      const doc = openPdf(await mixedPdf())
      for (let n = 1; n < doc.countObjects(); n++) {
        const o = doc.newIndirect(n).resolve()
        if (!o.isDictionary()) continue
        if (/NotoSans/.test(o.get('BaseFont').toString())) o.put('BaseFont', doc.newName(name))
        if (o.get('FontFile2').isStream() && /NotoSans/.test(o.get('FontName').toString())) {
          const tables = readTables(new Uint8Array(o.get('FontFile2').readStream().asUint8Array()))!
          tables.set('OS/2', new W().u16(1).i16(500).u16(400).u16(5).u16(0x0100).zeros(68).done())
          o.get('FontFile2').writeStream(sfnt(tables, 0x00010000))
        }
      }
      const notes: string[] = []
      const kept = keepFonts(doc, [0], notes)
      return { kept: kept.has(name), notes: notes.join('\n') }
    }
    expect((await run('ABCDEF+NotoSans')).kept).toBe(true)
    const whole = await run('NotoSans')
    expect(whole.kept).toBe(false)
    expect(whole.notes).toMatch(/NotoSans: licence \(fsType 256\)/)
  })

  it('puts w:embedTrueTypeFonts where the settings schema has it', () => {
    const open = '<w:settings xmlns:w="x">'
    expect(withEmbedSetting(`${open}<w:zoom w:percent="100"/><w:displayBackgroundShape/><w:defaultTabStop w:val="720"/></w:settings>`)).toBe(`${open}<w:zoom w:percent="100"/><w:displayBackgroundShape/><w:embedTrueTypeFonts/><w:defaultTabStop w:val="720"/></w:settings>`)
    expect(withEmbedSetting(`${open}<w:view w:val="web"></w:view><w:defaultTabStop w:val="720"/></w:settings>`)).toBe(`${open}<w:view w:val="web"></w:view><w:embedTrueTypeFonts/><w:defaultTabStop w:val="720"/></w:settings>`)
    expect(withEmbedSetting(`${open}<w:defaultTabStop w:val="720"/></w:settings>`)).toBe(`${open}<w:embedTrueTypeFonts/><w:defaultTabStop w:val="720"/></w:settings>`)
  })

  it('writes a cmap for thousands of letters, a regular face, and line metrics from the outlines', () => {
    // 9,000 letters on one glyph: one code each overflowed format 4's 16-bit length.
    const cmap = new Map<number, number>()
    for (let i = 0; i < 9000; i++) cmap.set(0x4e00 + i, 1 + (i % 2))
    const box: PathCommand[] = [
      { command: 'moveTo', args: [50, -150] },
      { command: 'lineTo', args: [450, -150] },
      { command: 'lineTo', args: [450, 700] },
      { command: 'lineTo', args: [50, 700] },
      { command: 'closePath', args: [] }
    ]
    const ttf = writeTrueType(
      { family: 'Test Many', glyphs: [{ commands: [], advance: 500 }, { commands: box, advance: 500 }, { commands: box, advance: 600 }], unitsPerEm: 1000, cmap, ascent: 0, descent: 0, fsType: 0, latin: true, arabic: false, italicAngle: -12 },
      [false, false, false]
    )
    const font = fontkit.create(Buffer.from(ttf))
    expect(font.glyphForCodePoint(0x4e00).id).toBe(1)
    expect(font.glyphForCodePoint(0x4e00 + 8999).id).toBe(2)
    expect(font.glyphForCodePoint(0x4e00 + 9000).id).toBe(0)
    // A font descriptor that says Ascent 0: the line still holds the outlines.
    expect(font.ascent).toBe(700)
    expect(font.descent).toBe(-150)
    // One face, regular in every table (an italic kept font is drawn as it is, not as an italic style).
    const os2 = readTables(ttf)!.get('OS/2')!
    expect((os2[62]! << 8) | os2[63]!).toBe(0x40)
    expect(font.subfamilyName).toBe('Regular')
    // Slanted by name: "It" ends a style, not a word.
    expect(['MinionPro-It', 'BoldIt', 'Arial-BoldItalicMT', 'Oblique'].map(slantedName)).toEqual([true, true, true, true])
    expect(['Explicit', 'Bit', 'Gotham-Credit'].map(slantedName)).toEqual([false, false, false])
  })

  it('gives a shade back to the page instead of letting the garbage collector free it', () => {
    // MuPDF.js hands fillShade the page's shade without a reference, but would drop one when the
    // wrapper is collected: the many-file crash. borrowed() takes the wrapper off that list.
    const doc = new mupdf.PDFDocument()
    const arr = (...values: number[]): mupdf.PDFObject => {
      const a = doc.newArray()
      for (const v of values) a.push(v)
      return a
    }
    const fn = doc.newDictionary()
    fn.put('FunctionType', 2)
    fn.put('Domain', arr(0, 1))
    fn.put('C0', arr(1, 0, 0))
    fn.put('C1', arr(0, 0, 1))
    fn.put('N', 1)
    const shading = doc.newDictionary()
    shading.put('ShadingType', 2)
    shading.put('ColorSpace', doc.newName('DeviceRGB'))
    shading.put('Coords', arr(0, 0, 100, 0))
    shading.put('Function', fn)
    const res = doc.newDictionary()
    res.put('Shading', doc.newDictionary())
    res.get('Shading').put('Sh0', doc.addObject(shading))
    doc.insertPage(-1, doc.addPage([0, 0, 100, 100], 0, res, '/Sh0 sh'))
    const registered: boolean[] = []
    const device = new mupdf.Device({
      fillShade(shade: mupdf.Shade) {
        borrowed(shade)
        // Already off the list: unregistering again finds nothing.
        registered.push((mupdf.Shade as unknown as { _finalizer: FinalizationRegistry<number> })._finalizer.unregister(shade))
      }
    })
    const page = doc.loadPage(0)
    page.run(device, mupdf.Matrix.identity)
    device.close()
    expect(registered).toEqual([false])
  })

  it('finds accented CFF glyphs built from a base and an accent (seac), which fontkit draws empty', () => {
    // A bare CFF: glyph 1 is "100 200 e acute endchar" (an é: accent at 100, 200); glyph 2 calls a
    // subroutine first (not followed); glyph 0 is .notdef.
    const index = (items: number[][]): number[] => {
      if (!items.length) return [0, 0]
      const offsets = [1]
      for (const it of items) offsets.push(offsets[offsets.length - 1]! + it.length)
      return [0, items.length, 1, ...offsets, ...items.flat()]
    }
    const num = (v: number): number[] => (v >= -107 && v <= 107 ? [v + 139] : v >= 108 && v <= 1131 ? [247 + ((v - 108) >> 8), (v - 108) & 255] : [28, (v >> 8) & 255, v & 255])
    const charStrings = index([[14], [...num(100), ...num(200), ...num(0x65), ...num(0xc2), 14], [...num(0), 10, 14]])
    const head = [1, 0, 4, 1]
    const name = index([[0x41]])
    const topOf = (at: number): number[] => index([[29, (at >>> 24) & 255, (at >> 16) & 255, (at >> 8) & 255, at & 255, 17]])
    const at = head.length + name.length + topOf(0).length + 2 + 2
    const cff = Uint8Array.from([...head, ...name, ...topOf(at), 0, 0, 0, 0, ...charStrings])
    const seac = seacOf(cff)
    expect([...seac.keys()]).toEqual([1])
    expect(seac.get(1)).toEqual([100, 200, 0x65, 0xc2])
  })

  it("gives the space the room the page leaves between words when it is wider than the font's", async () => {
    const pdf = await PDFDocument.create()
    const latin = await embedFace(pdf, 'latin')
    const page = pdf.addPage([600, 200])
    // Each word drawn with its space, the next word 10 pt further on (a page's word spacing).
    let x = 30
    for (const w of ['quick ', 'brown ', 'fox ', 'jumps ', 'over']) {
      page.drawText(w, { x, y: 120, size: 14, font: latin })
      x += latin.widthOfTextAtSize(w, 14) + 10
    }
    const kept = [...keepFonts(openPdf(new Uint8Array(await pdf.save())), [0]).values()][0]!
    const font = fontkit.create(Buffer.from(kept.ttf))
    const noto = fontkit.create(readFileSync(join(__dirname, '..', 'resources', 'fonts', 'NotoSans-Regular.ttf')))
    const own = noto.glyphForCodePoint(0x20).advanceWidth / noto.unitsPerEm
    expect(font.glyphForCodePoint(0x20).advanceWidth / font.unitsPerEm).toBeCloseTo(own + 10 / 14, 1)
  })

  it('splits words at a drawn space however narrow (a headline set a tenth of an em apart)', () => {
    // "...ات ال..." as a newspaper headline draws it at 15.4 pt: an isolated ta, a space of 0.098 em,
    // then alef and lam. The ta's left edge is 1.5 pt from the alef, closer than letters' joins allow.
    const source = { name: 'ABCDEF+N-Bold', data: new Uint8Array(1) } as unknown as Shown['source']
    const glyph = (gid: number, s: string, x: number, width: number): Shown => ({ source, gid, s, x, y: 88, width, em: width / 15.4, size: 15.4 })
    const shown = [glyph(21, 'ا', 148.4, 3.58), glyph(24, 'ت', 138, 10.4), glyph(1, ' ', 136.5, 1.51), glyph(21, 'ا', 132.9, 3.58), glyph(6, 'ل', 129, 3.93)]
    const seen = new Map<string, ArabicSeen>()
    seeArabic(shown, seen)
    const e = seen.get('ABCDEF+N-Bold')!
    // The ta stands alone (it was read as an initial ta joined to the next word's alef).
    expect([...e.forms.keys()].filter((k) => k.startsWith('1578|'))).toEqual(['1578|isol'])
    expect(e.words.map((w) => w.length)).toEqual([2, 2])
  })

  it('reads a ligature of two marks and gives each mark a glyph to start from', () => {
    // U+FC60 (shadda with fatha) is space + fatha + shadda in NFKC: the marks alone.
    const marks = String.fromCodePoint(0xfc60).normalize('NFKC').replace(new RegExp(`^[ ${String.fromCodePoint(0x640)}](?=\\p{M})`, 'u'), '')
    expect([...marks].map((c) => c.codePointAt(0))).toEqual([0x64e, 0x651])
    // A medial-form mark (U+FE77) is tatweel + fatha: the fatha alone.
    expect(String.fromCodePoint(0xfe77).normalize('NFKC').replace(new RegExp(`^[ ${String.fromCodePoint(0x640)}](?=\\p{M})`, 'u'), '')).toBe(String.fromCodePoint(0x64e))
    expect(mupdf).toBeDefined()
  })
})
