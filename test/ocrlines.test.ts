import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { embedFace } from '@engine/fonts'
import { exportOffice, modelOf, modelRead } from '@engine/office'
import { garbledFonts, garbledLine } from '@engine/office/build'
import type { ParagraphBlock } from '@engine/office/model'
import { mupdf } from '@engine/mupdf'
import type { StyledLine, StyleRun } from '@engine/paragraphs'

/**
 * PDF → Office: lines the file maps to nothing are read by text recognition (docs/decisions.md
 * §138) instead of kept as pictures (§68). The fixture's fonts lose their ToUnicode maps, as some
 * newspaper fonts have none: MuPDF reads every letter of theirs as U+FFFD.
 */

const BASE = { removeTatweel: true, digits: 'keep' as const, pageBreaks: false, pictureFolder: 'pictures' }
const UNMAPPED = String.fromCharCode(0xfffd)
const paragraphs = (model: ReturnType<typeof modelOf>): ParagraphBlock[] => model.pages.flatMap((p) => p.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph'))
const words = (b: ParagraphBlock): string => b.runs.map((r) => r.text).join('')

async function makeUnmapped(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const helvetica = await pdf.embedFont(StandardFonts.Helvetica)
  const arabic = await embedFace(pdf, 'arabic')
  const latin = await embedFace(pdf, 'latin')
  const page = pdf.addPage([520, 460])
  page.drawText('Readable heading', { x: 40, y: 420, size: 20, font: helvetica })
  // An Arabic line in the unmapped font.
  const line = 'يومية سياسية مستقلة'
  page.drawText(line, { x: 480 - arabic.widthOfTextAtSize(line, 18), y: 360, size: 18, font: arabic })
  // An English line in an unmapped font.
  page.drawText('The quick brown fox jumps', { x: 40, y: 300, size: 16, font: latin })
  // An Arabic line whose number is in a readable font (Helvetica keeps its map): right to left,
  // "حصل الفريق على", then 1606, then "نقطة هذا الموسم".
  const right = 'حصل الفريق على'
  const left = 'نقطة هذا الموسم'
  let x = 480 - arabic.widthOfTextAtSize(right, 16)
  page.drawText(right, { x, y: 240, size: 16, font: arabic })
  x -= helvetica.widthOfTextAtSize('1606', 16) + 6
  page.drawText('1606', { x, y: 240, size: 16, font: helvetica })
  x -= arabic.widthOfTextAtSize(left, 16) + 6
  page.drawText(left, { x, y: 240, size: 16, font: arabic })
  // Numbers joined by a waw ("2020 و2024"): the waw is a letter, not a decimal mark.
  // Right to left, each piece with the gap before the next one: a space, but none between "و" and "2024".
  const pieces: Array<[string, boolean, number]> = [['بين عامي', false, 4.5], ['2020', true, 4.5], ['و', false, 0.5], ['2024', true, 4.5], ['فقط', false, 0]]
  x = 480
  for (const [text, digits, gap] of pieces) {
    const font = digits ? helvetica : arabic
    x -= font.widthOfTextAtSize(text, 16)
    page.drawText(text, { x, y: 180, size: 16, font })
    x -= gap
  }
  // Nothing to read: a row of dots in the unmapped font stays a picture.
  page.drawText('. . . . . . . .', { x: 40, y: 120, size: 16, font: latin })
  page.drawText('The body text stays text.', { x: 40, y: 60, size: 12, font: helvetica })
  const doc = mupdf.Document.openDocument(new Uint8Array(await pdf.save()), 'application/pdf').asPDF()!
  try {
    doc.findPage(0).getInheritable('Resources').get('Font').forEach((value) => {
      const dict = value.resolve()
      if (dict.get('Subtype').toString() === '/Type0') dict.delete('ToUnicode')
    })
    return new Uint8Array(doc.saveToBuffer('').asUint8Array())
  } finally {
    doc.destroy()
  }
}

/**
 * An Arabic line whose font maps its glyphs to the wrong letters, as old newspaper fonts do: every
 * glyph id goes to a code in Latin Extended, Cyrillic and beyond, so the text reads as gibberish
 * while the page looks right. An English line in Helvetica stays readable.
 */
async function makeGarbled(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const helvetica = await pdf.embedFont(StandardFonts.Helvetica)
  const arabic = await embedFace(pdf, 'arabic')
  const page = pdf.addPage([520, 300])
  const line = 'يومية سياسية مستقلة'
  page.drawText(line, { x: 480 - arabic.widthOfTextAtSize(line, 18), y: 220, size: 18, font: arabic })
  page.drawText('The body text stays text.', { x: 40, y: 120, size: 12, font: helvetica })
  const doc = mupdf.Document.openDocument(new Uint8Array(await pdf.save()), 'application/pdf').asPDF()!
  try {
    const ranges = Array.from({ length: 16 }, (_, h) => {
      const hex = (n: number): string => n.toString(16).toUpperCase().padStart(4, '0')
      return `<${hex(h * 256)}> <${hex(h * 256 + 255)}> <${hex((h + 2) * 256)}>`
    })
    const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Wrong def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange ${ranges.length} beginbfrange ${ranges.join(' ')} endbfrange endcmap CMapName currentdict /CMap defineresource pop end end`
    doc.findPage(0).getInheritable('Resources').get('Font').forEach((value) => {
      const dict = value.resolve()
      if (dict.get('Subtype').toString() === '/Type0') dict.put('ToUnicode', doc.addStream(new TextEncoder().encode(cmap), doc.newDictionary()))
    })
    return new Uint8Array(doc.saveToBuffer('').asUint8Array())
  } finally {
    doc.destroy()
  }
}

describe('PDF to Office: fonts whose map gives the wrong letters (§138)', () => {
  it('tells gibberish from real text', () => {
    const run = (text: string, font: string): StyleRun => ({ text, size: 12, colour: [0, 0, 0], bold: false, italic: false, kind: 'sans', family: font, font })
    const line = (...runs: StyleRun[]): StyledLine => ({ text: runs.map((r) => r.text).join(''), runs, box: [0, 0, 100, 12], baseline: 10, start: 0, rtl: false, size: 12, colour: [0, 0, 0], bold: false, italic: false, kind: 'sans', horizontal: true, mixed: false, tabular: false })
    // From a real 2021 page: "صدارة الترتيب، حيث حصل على" in an old Arabic font, and its digits alone.
    const garbled = line(run('≈∏Y π°üM å«M ,Ö«JôàdG IQGó```°U', 'AXt'))
    const digits = line(run('1606', 'AXt'))
    const english = line(run('“Crème brûlée” — the café’s menu, 2024 (50%)', 'Minion'))
    const french = line(run('Le gouvernement a annoncé à Genève une réforme économique', 'Minion'))
    const arabic = line(run('صدارة الترتيب، حيث حصل على «1606» نقطة', 'Plex'))
    const fonts = garbledFonts([garbled, digits, english, french, arabic])
    expect([...fonts]).toEqual(['AXt'])
    expect(garbledLine(garbled, fonts)).toBe(true)
    expect(garbledLine(digits, fonts)).toBe(false)
    expect(garbledLine(english, fonts)).toBe(false)
    expect(garbledLine(arabic, fonts)).toBe(false)
  })

  it('keeps such a line as a picture, reads it with recognition, and keeps it as it is where its font is kept', async () => {
    const bytes = await makeGarbled()
    const raw = mupdf.Document.openDocument(bytes, 'application/pdf')
    const printed = raw.loadPage(0).toStructuredText('preserve-whitespace').asText()
    raw.destroy()
    // The fixture really reads as gibberish: no Arabic letter, no U+FFFD.
    expect(printed).not.toMatch(/[؀-ۿ]/)
    expect(printed).not.toContain(UNMAPPED)
    const off = modelOf(bytes, BASE)
    expect(paragraphs(off).map(words)).toEqual(['The body text stays text.'])
    expect(off.pages[0]!.blocks.filter((b) => b.kind === 'picture').length).toBe(1)
    // Kept fonts draw the right glyphs from those codes: the line stays text as it is (§135).
    const kept = modelOf(bytes, { ...BASE, keepFonts: true })
    expect(paragraphs(kept).length).toBe(2)
    const { model, read } = await modelRead(bytes, BASE)
    expect(read).toBe(1)
    expect(paragraphs(model).map(words).join('\n')).toContain('يومية سياسية مستقلة')
    expect(model.pages[0]!.blocks.filter((b) => b.kind === 'picture').length).toBe(0)
  }, 60_000)
})

describe('PDF to Office: unreadable lines read by text recognition (§138)', () => {
  it('turns the lines it reads into text in their place, and keeps the rest as pictures', async () => {
    const bytes = await makeUnmapped()
    // Without reading, all four lines are pictures (§68).
    const before = modelOf(bytes, BASE)
    expect(before.pages[0]!.blocks.filter((b) => b.kind === 'picture').length).toBe(5)
    const seen: string[] = []
    const { model, read } = await modelRead(bytes, BASE, undefined, { seen: (_l, text, confidence, kept) => seen.push(`${kept ? 'text' : 'picture'} ${confidence.toFixed(2)} ${text}`) })
    console.log(seen.join('\n'))
    expect(read).toBe(4)
    const texts = paragraphs(model).map(words)
    const all = texts.join('\n')
    expect(all).not.toContain(UNMAPPED)
    expect(all).toContain('يومية سياسية مستقلة')
    expect(all).toMatch(/The quick brown fox jumps/i)
    // The number comes from the file's own text, in reading order between the two stretches.
    expect(all).toContain('حصل الفريق على 1606 نقطة هذا الموسم')
    expect(all).toContain('بين عامي 2020 و2024 فقط')
    // The dots stay a picture, where they were (baseline 120 from the bottom: about 325–345 from the top).
    const pictures = model.pages[0]!.blocks.filter((b) => b.kind === 'picture')
    expect(pictures.length).toBe(1)
    expect(pictures[0]!.box[1] < 335 && pictures[0]!.box[3] > 335).toBe(true)
    // A read line keeps its place and size; the PDF's font (no map for these letters) is not kept for it.
    const arabicLine = paragraphs(model).find((p) => words(p).includes('يومية'))!
    expect(arabicLine.rtl).toBe(true)
    expect(arabicLine.runs[0]!.size).toBeCloseTo(18, 0)
    expect(arabicLine.runs.every((r) => r.font === '')).toBe(true)
  }, 120_000)

  it('writes the read text into Word and PowerPoint; off, the lines stay pictures', async () => {
    const bytes = await makeUnmapped()
    for (const format of ['pptx', 'docx'] as const) {
      const on = await exportOffice(bytes, { ...BASE, format, readUnreadable: true })
      const off = await exportOffice(bytes, { ...BASE, format })
      const xml = async (b: Uint8Array): Promise<string> => {
        const zip = await JSZip.loadAsync(b)
        let all = ''
        for (const name of Object.keys(zip.files).filter((n) => n.endsWith('.xml'))) all += await zip.file(name)!.async('string')
        return all
      }
      expect(await xml(on.bytes), format).toContain('يومية سياسية مستقلة')
      expect(await xml(off.bytes), format).not.toContain('يومية')
      expect(on.read, format).toBe(4)
      expect(off.read, format).toBe(0)
      expect(on.pictures, format).toBe(off.pictures - 4)
    }
  }, 180_000)

  it('stops when asked, and says how far it got', async () => {
    const bytes = await makeUnmapped()
    const controller = new AbortController()
    const steps: number[] = []
    const run = exportOffice(bytes, { ...BASE, format: 'docx', readUnreadable: true }, undefined, {
      signal: controller.signal,
      progress: (f) => {
        steps.push(f)
        controller.abort()
      }
    })
    await expect(run).rejects.toMatchObject({ code: 'cancelled' })
    expect(steps[0]).toBe(0)
  }, 60_000)
})
