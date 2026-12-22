import { PdfError } from '../errors'
import { free, mupdf, openPdf, type PdfDoc } from '../mupdf'
import { buildModel, pageLinesOf, type BuildOptions } from './build'
import { readUnreadableLines, type ReadOptions } from './ocrlines'
import { writeDeck } from './deck'
import { writeDocx } from './docx'
import type { StyleRun } from '../paragraphs'
import { learnFallbacks, useKeptFonts } from './fonts'
import { keepFonts } from './keepfonts'
import type { DocModel } from './model'
import { writeMarkdown, writePlainText } from './plain'
import { writePptx } from './pptx'
import { sheetLines, writeXlsx, type XlsxMode } from './xlsx'

/**
 * PDF → Word, PowerPoint, Markdown and text (docs/decisions.md §49,
 * docs/research-pdf-to-office.md). An editable approximation, said so in the interface:
 * a PDF records where letters are drawn, not paragraphs or tables, so these are rebuilt.
 */

export type OfficeFormat = 'docx' | 'pptx' | 'xlsx' | 'md' | 'txt'

export interface ExportOptions extends BuildOptions {
  format: OfficeFormat
  /** Word: start every PDF page on a new page (flowing text). */
  pageBreaks: boolean
  /**
   * Word: keep the look of each page (default) or flowing text (docx.ts). PowerPoint: keep the look
   * (a slide like each page, pptx.ts) or 'deck', a presentation made from the stories (deck.ts).
   */
  layout?: 'exact' | 'flow' | 'deck'
  /** PowerPoint 'deck': every word on the slides (default), or each story's opening paragraph with the rest in the notes. */
  slideText?: 'all' | 'opening'
  /** Markdown: the folder name (beside the file) for its pictures. */
  pictureFolder: string
  /** Excel: a sheet per page, or a sheet per ruled table. */
  sheets?: XlsxMode
  /** Word and PowerPoint (keeping the look or flowing; not 'deck'): embed the PDF's own fonts (keepfonts.ts, §135). */
  keepFonts?: boolean
  /**
   * Word, PowerPoint, Markdown and text: read lines the file maps to nothing with text recognition
   * (ocrlines.ts, §138) instead of keeping them as pictures. Slower: a fraction of a second a line.
   */
  readUnreadable?: boolean
}

export interface ExportResult {
  bytes: Uint8Array
  /** Files that go beside the main file (Markdown's pictures), by name inside `pictureFolder`. */
  extra: Array<{ name: string; bytes: Uint8Array }>
  pages: number
  paragraphs: number
  tables: number
  pictures: number
  /** Lines the file maps to nothing that text recognition turned into text (§138). */
  read: number
}

export function modelOf(bytes: Uint8Array, options: BuildOptions, password?: string): DocModel {
  const doc = openPdf(bytes, password)
  try {
    return buildModel(doc, options)
  } finally {
    free(doc)
  }
}

/** The model, with lines the file maps to nothing read by text recognition first (ocrlines.ts, §138). */
export async function modelRead(bytes: Uint8Array, options: BuildOptions, password?: string, read: ReadOptions = {}): Promise<{ model: DocModel; read: number }> {
  const doc = openPdf(bytes, password)
  try {
    const lines = pageLinesOf(doc, options)
    const r = await readUnreadableLines(doc, lines, read)
    return { model: buildModel(doc, options, lines), read: r.read }
  } finally {
    free(doc)
  }
}

/** Lines as printed, for choosing stand-in fonts by width: a justified paragraph's last line only (the others are stretched). */
function fontSamples(model: DocModel): Array<{ runs: StyleRun[]; width: number }> {
  const paragraphs = model.pages.flatMap((p) => p.blocks.flatMap((b) => (b.kind === 'paragraph' ? [b] : b.kind === 'table' ? b.rows.flat().flatMap((c) => c.paragraphs) : [])))
  return paragraphs.flatMap((b) => (b.alignment === 'justify' ? b.lines.slice(-1) : b.lines).map((l) => ({ runs: l.runs, width: l.box[2] - l.box[0] })))
}

const nothingFound = (): PdfError => new PdfError('unsupported', 'No text or pictures were found. A scanned PDF needs text recognition (OCR) first.')

/** A page as a picture (the deck's contents slide): JPEG, about 1400 pixels on its long side. */
function coverOf(bytes: Uint8Array, index: number, password?: string): { data: Uint8Array; width: number; height: number } | null {
  const doc = openPdf(bytes, password)
  let page: ReturnType<typeof doc.loadPage> | null = null
  let pixmap: mupdf.Pixmap | null = null
  try {
    if (index < 0 || index >= doc.countPages()) return null
    page = doc.loadPage(index)
    const b = page.getBounds()
    const width = b[2] - b[0]
    const height = b[3] - b[1]
    const k = Math.min(3, 1400 / Math.max(1, width, height))
    pixmap = page.toPixmap(mupdf.Matrix.scale(k, k), mupdf.ColorSpace.DeviceRGB, false, true)
    return { data: new Uint8Array(pixmap.asJPEG(85)), width, height }
  } catch {
    return null
  } finally {
    free(pixmap, page, doc)
  }
}

export async function exportOffice(bytes: Uint8Array, options: ExportOptions, password?: string, run: ReadOptions = {}): Promise<ExportResult> {
  const layout = options.layout ?? 'exact'
  const deck = options.format === 'pptx' && layout === 'deck'
  // Writers that place things where they were take the page's drawings (art); flowing ones its charts as pictures.
  const art = (options.format === 'pptx' && !deck) || (options.format === 'docx' && layout === 'exact')
  // Slides are not justified: the tatweel that stretched Arabic words to justify the PDF's lines goes.
  const removeTatweel = options.removeTatweel || deck
  // The PDF's own fonts are embedded only by Word and by PowerPoint keeping the look (§135).
  const keeping = !!options.keepFonts && (options.format === 'docx' || (options.format === 'pptx' && !deck))
  const buildOptions: BuildOptions = { ...options, keepFonts: keeping, removeTatweel, art, figures: !art && (options.format === 'docx' || options.format === 'md' || deck) }
  // Excel leaves such lines out (a sheet is for data, §68): nothing to read there.
  if (options.format === 'xlsx') return workbook(bytes, { ...options, ...buildOptions }, password)
  const { model, read } = options.readUnreadable ? await modelRead(bytes, buildOptions, password, run) : { model: modelOf(bytes, buildOptions, password), read: 0 }
  const blocks = model.pages.flatMap((p) => p.blocks)
  const stats = {
    pages: model.pages.length,
    paragraphs: blocks.filter((b) => b.kind === 'paragraph').length,
    tables: blocks.filter((b) => b.kind === 'table').length,
    // Table cells hold pictures too: their lines the file maps to nothing (§68); and positioned writers' drawings.
    pictures:
      blocks.reduce((n, b) => n + (b.kind === 'picture' ? 1 : b.kind === 'table' ? b.rows.flat().reduce((m, c) => m + c.pictures.length, 0) : 0), 0) +
      model.pages.reduce((n, p) => n + p.drawn.filter((d) => d.kind === 'picture').length, 0),
    read
  }
  const shapes = model.pages.reduce((n, p) => n + p.drawn.length, 0)
  if (stats.paragraphs + stats.tables + stats.pictures + shapes === 0) {
    throw nothingFound()
  }
  if (options.format === 'docx' || (options.format === 'pptx' && !deck)) learnFallbacks(fontSamples(model))
  if (keeping) {
    // A font that cannot be kept never stops the export: it goes out with the stand-ins, as without the option.
    let doc: PdfDoc | null = null
    try {
      doc = openPdf(bytes, password)
      useKeptFonts(keepFonts(doc, options.pages ?? Array.from({ length: doc.countPages() }, (_, i) => i)))
    } catch {
      useKeptFonts(null)
    } finally {
      free(doc)
    }
  }
  try {
    return await written(bytes, options, model, stats, layout, deck, password)
  } finally {
    useKeptFonts(null)
  }
}

/** Excel: a sheet for each page, or for each ruled table (xlsx.ts). */
async function workbook(bytes: Uint8Array, options: ExportOptions, password?: string): Promise<ExportResult> {
  const doc = openPdf(bytes, password)
  try {
    const pageLines = pageLinesOf(doc, { ...options, glyphs: true })
    // Only text goes into cells: pages that are pictures would give empty sheets, and hold no tables to find.
    if (!pageLines.some((pl) => sheetLines(pl).length > 0)) throw nothingFound()
    const model = buildModel(doc, options, pageLines)
    const tables = model.pages.flatMap((p) => p.blocks).filter((b) => b.kind === 'table').length
    const sheets = options.sheets ?? 'page'
    if (sheets === 'tables' && tables === 0) throw new PdfError('unsupported', 'No ruled tables were found. Choose "A sheet for each page" instead.')
    return { bytes: await writeXlsx(model, pageLines, sheets, options), extra: [], pages: model.pages.length, paragraphs: 0, tables, pictures: 0, read: 0 }
  } finally {
    free(doc)
  }
}

async function written(bytes: Uint8Array, options: ExportOptions, model: DocModel, stats: Omit<ExportResult, 'bytes' | 'extra'>, layout: NonNullable<ExportOptions['layout']>, deck: boolean, password?: string): Promise<ExportResult> {
  switch (options.format) {
    case 'docx':
      return { bytes: await writeDocx(model, { layout: layout === 'flow' ? 'flow' : 'exact', pageBreaks: options.pageBreaks }), extra: [], ...stats }
    case 'pptx': {
      if (!deck) return { bytes: await writePptx(model), extra: [], ...stats }
      const made = await writeDeck(model, { text: options.slideText ?? 'all', cover: coverOf(bytes, options.pages?.[0] ?? 0, password) })
      if (made.stories === 0) throw new PdfError('unsupported', 'No text or pictures to make slides from were found. Choose "Keep the look" instead.')
      return { bytes: made.bytes, extra: [], ...stats }
    }
    case 'md': {
      const rtl = model.pages.some((p) => p.blocks.some((b) => b.kind === 'paragraph' && b.rtl))
      const md = writeMarkdown(model, options.pictureFolder, rtl)
      return { bytes: new TextEncoder().encode(md.text), extra: md.pictures, ...stats }
    }
    case 'txt':
      return { bytes: new TextEncoder().encode(writePlainText(model)), extra: [], ...stats }
    default:
      throw new PdfError('unsupported', `Unknown format ${options.format}`)
  }
}
