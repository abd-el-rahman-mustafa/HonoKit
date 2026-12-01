import { createHash } from 'node:crypto'
import JSZip from 'jszip'
import PptxGenJS from 'pptxgenjs'
import { BRAND } from '@shared/brand'
import { directedRuns, type DirectedRun } from './bidiruns'
import { EMU, hex, shapeParts, solid, svgExtension } from './drawingml'
import { joinedRuns, linkTrimmed, textBoxes, type TextBox } from './fit'
import { ARABIC, descentShare, drawnFamilies, fontsFor, keptFontsUsed } from './fonts'
import type { KeptFont } from './keepfonts'
import { eotOf } from './truetype'
import type { Box, DocModel, LineBlock, PageModel, ParagraphBlock, PictureBlock, ShapeBlock, TableBlock, TableCell } from './model'
import type { Rule } from './scene'

/**
 * The model as a PowerPoint deck (research §4.2, §7, §10; decisions §118): one slide per page that
 * looks like the page and is made of what PowerPoint itself edits —
 *
 * - the page's drawings as shapes (rectangles, lines, outlines with their fills, lines and dashes),
 *   art PowerPoint cannot draw alike as pictures of just that art (SVG when it is plain vectors, with
 *   a PNG stand-in), the page's pictures as pictures, all in the PDF's paint order;
 * - ruled tables as PowerPoint tables, the rules as cell borders and the fills as cell shading;
 * - each paragraph one text box that wraps where the PDF's lines broke (fit.ts), so editing it
 *   re-flows the paragraph; a paragraph that cannot keeps its lines with line breaks.
 *
 * pptxgenjs writes the empty deck (masters, notes); the slides' contents are written here, as
 * pptxgenjs has no custom geometry, SVG pictures, cell borders per side or exact text placement.
 *
 * Arabic: right-to-left paragraphs (rtl="1"), the Arabic font in the complex-script slot and the
 * Latin one in the Latin slot, so digits and Latin words keep a Latin font (fonts.ts).
 */

/** Characters XML 1.0 does not allow, and markup. */
export const CONTROL = new RegExp(`[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F${String.fromCodePoint(0xfffe, 0xffff)}]`, 'g')
export const esc = (s: string): string => s.replace(CONTROL, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * Line spacing as PowerPoint draws it (measured on its PDF export, Arial, Georgia, Calibri, Times New
 * Roman, Segoe UI, Courier New, Tahoma, Simplified Arabic and Dubai at 10 and 20 pt): a percentage
 * of 1.2 times the size, whatever the font, kept to a thousandth; spacing in points is rounded to
 * whole points (11.5 came out 12, a paragraph of 10 lines 5 points too long).
 */
const percentOf = (pitch: number, size: number): number => pitch / (1.2 * size)
/** The spacing as written: a share of 1.2 × size, in thousandths of a percent. */
const percentWritten = (pitch: number, size: number): number => Math.max(10000, Math.round(percentOf(pitch, size) * 100000))

/** A quarter of the line (PowerPoint keeps 0.249 below the baseline when the spacing is above 100 %). */
const QUARTER = 0.249

/**
 * How far below the baseline PowerPoint keeps a line (points), measured on its PDF export (research
 * §10; nine Latin and five Arabic fonts, 80–160 %): at 100 % the font's own descent (`descent`,
 * fonts.ts descentShare × size); tighter, the space comes off the top, but a font deeper than a
 * quarter of the line loses a quarter of the cut below too; wider, a quarter of the line, or the
 * font's descent when that is deeper — and a font deeper than a quarter of 1.2 × size adds the excess.
 */
function belowBaseline(pitch: number, size: number, descent: number): number {
  const pct = percentWritten(pitch, size) / 100000
  const quarter = QUARTER * pct * 1.2 * size
  const over = Math.max(0, descent - QUARTER * 1.2 * size)
  if (pct <= 1) return descent > quarter ? quarter + over : descent
  return descent > quarter ? descent : quarter + over
}

/** Where PowerPoint puts a line's baseline below the line's top (points). */
const baselineIn = (pitch: number, size: number, descent: number): number => (percentWritten(pitch, size) / 100000) * 1.2 * size - belowBaseline(pitch, size, descent)

/** A line's descent at 100 % (points): the deepest of the fonts its letters are drawn in. */
function descentOf(line: LineBlock): number {
  let deepest = 0
  for (const r of line.runs) for (const family of drawnFamilies(r)) deepest = Math.max(deepest, descentShare(family, r.bold, r.italic) * r.size)
  return deepest || descentShare('', false, false) * Math.max(1, ...line.runs.map((r) => r.size))
}

export interface Media {
  name: string
  bytes: Uint8Array
  /** Type and content hash, to store a repeated picture once. */
  key?: string
}

/** One slide being written: its shapes' XML, ids, pictures and links, and their relationships. */
export class SlideXml {
  private next = 2
  readonly parts: string[] = []
  readonly rels: Array<{ id: string; target: string; link?: boolean }> = []
  private readonly links = new Map<string, string>()
  constructor(
    private readonly media: Media[],
    /** Page points → slide EMU. */
    private readonly s: number,
    private readonly dx: number,
    private readonly dy: number
  ) {}
  id(): number {
    return this.next++
  }
  x(v: number): number {
    return Math.round((this.dx + v * this.s) * EMU)
  }
  y(v: number): number {
    return Math.round((this.dy + v * this.s) * EMU)
  }
  len(v: number): number {
    return Math.max(0, Math.round(v * this.s * EMU))
  }
  get scale(): number {
    return this.s
  }
  /**
   * A picture file in the deck, related to this slide; its relationship id. A picture the deck
   * already holds (a logo on every page) is stored once and related once per slide.
   */
  embed(bytes: Uint8Array, ext: 'png' | 'jpeg' | 'svg'): string {
    const key = `${ext}:${createHash('sha256').update(bytes).digest('hex')}`
    let index = this.media.findIndex((m) => m.key === key)
    if (index < 0) {
      index = this.media.length
      this.media.push({ name: `hk${index + 1}.${ext}`, bytes, key })
    }
    const id = `rIdHk${index + 1}`
    if (!this.rels.some((r) => r.id === id)) this.rels.push({ id, target: `../media/${this.media[index]!.name}` })
    return id
  }
  /** A web or mail address this slide links to; its relationship id (one per address). */
  link(uri: string): string {
    let id = this.links.get(uri)
    if (!id) {
      id = `rIdHkL${this.links.size + 1}`
      this.links.set(uri, id)
      this.rels.push({ id, target: uri, link: true })
    }
    return id
  }
}

/**
 * A run's link: clicking it opens the address. PowerPoint draws linked text in the theme's link
 * colour unless told to keep the text's own (Office 2019's hlinkClr extension).
 */
export const linkXml = (sx: SlideXml, uri: string): string =>
  `<a:hlinkClick r:id="${sx.link(uri)}"><a:extLst><a:ext uri="{A12FA001-AC4F-418D-AE19-62706E023703}"><ahyp:hlinkClr xmlns:ahyp="http://schemas.microsoft.com/office/drawing/2018/hyperlinkcolor" val="tx"/></a:ext></a:extLst></a:hlinkClick>`

function xfrm(sx: SlideXml, box: Box, flip = ''): string {
  return `<a:xfrm${flip}><a:off x="${sx.x(box[0])}" y="${sx.y(box[1])}"/><a:ext cx="${sx.len(box[2] - box[0])}" cy="${sx.len(box[3] - box[1])}"/></a:xfrm>`
}

function shapeXml(sx: SlideXml, b: ShapeBlock): string {
  const id = sx.id()
  const { box, flip, body } = shapeParts(b, (v) => sx.len(v))
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Shape ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(sx, box, flip)}${body}</p:spPr></p:sp>`
}

function pictureXml(sx: SlideXml, b: PictureBlock): string {
  const id = sx.id()
  const png = sx.embed(b.data, b.type === 'jpg' ? 'jpeg' : 'png')
  const svg = b.svg ? sx.embed(b.svg, 'svg') : null
  const ext = svg ? svgExtension(svg) : ''
  return `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${png}">${ext}</a:blip><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(sx, b.box)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
}

function runXml(sx: SlideXml, r: DirectedRun, spacing: number): string {
  const pieces = linkTrimmed(r)
  if (pieces.length > 1) return pieces.map((p) => runXml(sx, p, spacing)).join('')
  const f = fontsFor(r)
  const sz = Math.max(100, Math.min(400000, Math.round(r.size * sx.scale * 100)))
  const spc = Math.round(spacing * sx.scale * 100)
  // No kerning: the widths were fitted without it (fit.ts).
  // One bold for the run: its Arabic font's when it has Arabic letters (DrawingML has no separate complex-script bold).
  const bold = ARABIC.test(r.text) ? f.arabicBold : f.latinBold
  const italic = ARABIC.test(r.text) ? f.arabicItalic : f.latinItalic
  return `<a:r><a:rPr lang="${r.rtl ? 'ar-AE' : 'en-US'}" sz="${sz}" b="${bold ? 1 : 0}" i="${italic ? 1 : 0}" kern="0"${spc ? ` spc="${spc}"` : ''} dirty="0"><a:solidFill><a:srgbClr val="${hex(r.colour)}"/></a:solidFill><a:latin typeface="${esc(f.latin)}"/><a:cs typeface="${esc(f.arabic)}"/>${r.link ? linkXml(sx, r.link) : ''}</a:rPr><a:t>${esc(r.text)}</a:t></a:r>`
}

/**
 * A line break, in the fonts and size of the run it ends: a break left in the theme's font made its
 * line as deep as that font (a Segoe UI line's baseline moved by 0.03 of the size).
 */
function breakXml(sx: SlideXml, r: DirectedRun | undefined): string {
  const f = r ? fontsFor(r) : null
  const fonts = f ? `<a:latin typeface="${esc(f.latin)}"/><a:cs typeface="${esc(f.arabic)}"/>` : ''
  return `<a:br><a:rPr lang="${r?.rtl ? 'ar-AE' : 'en-US'}" sz="${Math.max(100, Math.min(400000, Math.round((r?.size ?? 10) * sx.scale * 100)))}" dirty="0">${fonts}</a:rPr></a:br>`
}

/** Where a text box lies inside a table cell: room left between it and the cell's left and right edges (points). */
interface Inset {
  left: number
  right: number
}

/**
 * Paragraph properties and runs of one text box; `inset` places it inside a table cell, `before` is
 * the space above it there. PowerPoint's marL is the margin on the paragraph's start side.
 */
function paragraphXml(sx: SlideXml, b: ParagraphBlock, tb: TextBox, inset: Inset | null = null, before = 0): string {
  const algn = tb.wrap && tb.align === 'justify' ? 'just' : b.alignment === 'centre' ? 'ctr' : (b.alignment === 'end') !== b.rtl ? 'r' : 'l'
  const hang = tb.firstIndent < 0 ? -tb.firstIndent : 0
  const first = tb.firstIndent > 0 ? tb.firstIndent : 0
  // Lines kept with breaks need no margin on the side they grow toward: a wider substitute font
  // wrapped "من طرف إلى طرف، مع مفتاح الشركة كمستلم إضافي" inside a cell that had room for it.
  const grows = !tb.wrap && b.alignment !== 'centre' ? (b.alignment === 'end' ? 'start' : 'end') : null
  const start = inset && grows !== 'start' ? (b.rtl ? inset.right : inset.left) : 0
  const end = inset && grows !== 'end' ? (b.rtl ? inset.left : inset.right) : 0
  const marL = sx.len(start + hang)
  const marR = sx.len(end)
  const indent = sx.len(first) - sx.len(hang)
  const margin = `${marL ? ` marL="${marL}"` : ''}${marR ? ` marR="${marR}"` : ''}${indent ? ` indent="${indent}"` : ''}`
  const pPr = `<a:pPr algn="${algn}"${b.rtl ? ' rtl="1"' : ' rtl="0"'}${margin}><a:lnSpc><a:spcPct val="${percentWritten(tb.pitch, tb.size)}"/></a:lnSpc><a:spcBef><a:spcPts val="${Math.max(0, Math.round(before * sx.scale * 100))}"/></a:spcBef><a:spcAft><a:spcPts val="0"/></a:spcAft><a:buNone/></a:pPr>`
  let runs: string
  if (tb.wrap) runs = directedRuns(joinedRuns(tb.lines), b.rtl).map((r) => runXml(sx, r, tb.spacing[0] ?? 0)).join('')
  else {
    runs = ''
    let previous: DirectedRun | undefined
    tb.lines.forEach((l, i) => {
      const pieces = directedRuns(l.runs, b.rtl)
      // The break belongs to the line it ends (its last run in logical order).
      if (i > 0) runs += breakXml(sx, previous ?? pieces[0])
      runs += pieces.map((r) => runXml(sx, r, tb.spacing[i] ?? 0)).join('')
      previous = pieces[pieces.length - 1] ?? previous
    })
  }
  return `<a:p>${pPr}${runs}</a:p>`
}

function textBoxXml(sx: SlideXml, b: ParagraphBlock, tb: TextBox): string {
  const id = sx.id()
  const first = tb.lines[0]!
  const top = first.baseline - baselineIn(tb.pitch, tb.size, descentOf(first))
  const height = tb.pitch * tb.lines.length
  const box: Box = [tb.left, top, tb.left + tb.width, top + height]
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(sx, box)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="${tb.wrap ? 'square' : 'none'}" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"><a:spAutoFit/></a:bodyPr><a:lstStyle/>${paragraphXml(sx, b, tb)}</p:txBody></p:sp>`
}

/** A paragraph's text boxes, and its bullets printed apart from their text, each at its place. */
function paragraphShapes(sx: SlideXml, b: ParagraphBlock): string {
  let out = bulletShapes(sx, b)
  for (const tb of textBoxes(b)) out += textBoxXml(sx, b, tb)
  return out
}

/** Bullets printed apart from their text (in a table cell too), each in a small box at its place. */
function bulletShapes(sx: SlideXml, b: ParagraphBlock): string {
  let out = ''
  for (const l of b.lines)
    if (l.marker?.runs.length) {
      const bullet: ParagraphBlock = { ...b, alignment: 'start', lines: [{ runs: l.marker.runs, box: l.marker.box, baseline: l.baseline }] }
      for (const tb of textBoxes(bullet)) out += textBoxXml(sx, bullet, tb)
    }
  return out
}

const borderXml = (sx: SlideXml, side: 'L' | 'R' | 'T' | 'B', rule: Rule | null | undefined): string =>
  rule ? `<a:ln${side} w="${Math.max(1, sx.len(Math.max(0.25, rule.width)))}" cap="flat" cmpd="sng" algn="ctr">${solid({ colour: rule.colour, alpha: 1 })}<a:prstDash val="solid"/></a:ln${side}>` : `<a:ln${side} w="0"><a:noFill/></a:ln${side}>`

/** A cell's text: each paragraph placed inside the cell where it was (its margins and the space above it). */
function cellXml(sx: SlideXml, cell: TableCell, extra: string): string {
  const box = cell.box!
  const items = cell.paragraphs.flatMap((p) => textBoxes(p).map((tb) => ({ p, tb })))
  items.sort((a, b) => a.tb.lines[0]!.baseline - b.tb.lines[0]!.baseline)
  let body = ''
  let top = 0
  // The bottom of the cell's text so far: the last line's baseline and what lies below it.
  let bottom: number | null = null
  for (const { p, tb } of items) {
    const inset = { left: Math.max(0, tb.left - box[0]), right: Math.max(0, box[2] - (tb.left + tb.width)) }
    const lineTop = tb.lines[0]!.baseline - baselineIn(tb.pitch, tb.size, descentOf(tb.lines[0]!))
    let before = 0
    if (bottom === null) top = Math.max(0, lineTop - box[1])
    else before = Math.max(0, lineTop - bottom)
    body += paragraphXml(sx, p, tb, inset, before)
    const lastLine = tb.lines[tb.lines.length - 1]!
    bottom = lastLine.baseline + belowBaseline(tb.pitch, tb.size, descentOf(lastLine))
  }
  // An empty cell takes the least height: a tiny empty paragraph.
  if (!body) body = '<a:p><a:pPr><a:lnSpc><a:spcPts val="100"/></a:lnSpc></a:pPr><a:endParaRPr lang="en-US" sz="100" dirty="0"/></a:p>'
  const b = cell.borders
  const fill = cell.shading ? solid({ colour: cell.shading, alpha: 1 }) : '<a:noFill/>'
  return `<a:tc${extra}><a:txBody><a:bodyPr/><a:lstStyle/>${body}</a:txBody><a:tcPr marL="0" marR="0" marT="${sx.len(top)}" marB="0" anchor="t">${borderXml(sx, 'L', b?.left)}${borderXml(sx, 'R', b?.right)}${borderXml(sx, 'T', b?.top)}${borderXml(sx, 'B', b?.bottom)}${fill}</a:tcPr></a:tc>`
}

const MERGED = '<a:tc hMerge="1"><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US" sz="100" dirty="0"/></a:p></a:txBody><a:tcPr/></a:tc>'

function tableXml(sx: SlideXml, t: TableBlock): string {
  const id = sx.id()
  const grid = t.columns.map((w) => `<a:gridCol w="${Math.max(1, sx.len(w))}"/>`).join('')
  const rows = t.rows
    .map((row, r) => {
      const cells = row.map((cell) => cellXml(sx, cell, cell.span > 1 ? ` gridSpan="${cell.span}"` : '') + MERGED.repeat(cell.span - 1)).join('')
      return `<a:tr h="${Math.max(1, sx.len(t.rowHeights[r] ?? 0))}">${cells}</a:tr>`
    })
    .join('')
  const box = t.box
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${sx.x(box[0])}" y="${sx.y(box[1])}"/><a:ext cx="${sx.len(box[2] - box[0])}" cy="${sx.len(box[3] - box[1])}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="0" bandRow="0"/><a:tblGrid>${grid}</a:tblGrid>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
}

/** The slide's shapes: drawings in paint order, then tables, then pictures of unreadable lines, then text. */
function slideShapes(sx: SlideXml, page: PageModel): string {
  const parts: string[] = []
  for (const d of page.drawn) parts.push(d.kind === 'shape' ? shapeXml(sx, d) : pictureXml(sx, d))
  for (const b of page.blocks) {
    if (b.kind === 'table' && b.placed) parts.push(tableXml(sx, b))
  }
  for (const b of page.blocks) {
    if (b.kind === 'picture') parts.push(pictureXml(sx, b))
    else if (b.kind === 'table') for (const cell of b.rows.flat()) for (const p of cell.pictures) parts.push(pictureXml(sx, p))
  }
  for (const b of page.blocks) {
    if (b.kind === 'paragraph') parts.push(paragraphShapes(sx, b))
    else if (b.kind === 'table' && b.placed) for (const cell of b.rows.flat()) for (const p of cell.paragraphs) parts.push(bulletShapes(sx, p))
    // A table without its drawn cells (not built for placing): its text where it was.
    else if (b.kind === 'table' && !b.placed) for (const cell of b.rows.flat()) for (const p of cell.paragraphs) parts.push(paragraphShapes(sx, p))
  }
  return parts.join('')
}

/** The page's text in reading order: the slide's notes (PowerPoint's search, screen readers). */
function notesOf(page: PageModel): string {
  return page.blocks
    .flatMap((b) => (b.kind === 'paragraph' ? [b] : b.kind === 'table' ? b.rows.flat().flatMap((c) => c.paragraphs) : []))
    .map((p) => p.runs.map((r) => r.text).join(''))
    .filter((t) => t.trim())
    .join('\n')
}

/** PowerPoint's largest slide side: 56 inches. */
const MOST = 56 * 72

export async function writePptx(model: DocModel): Promise<Uint8Array> {
  const pres = new PptxGenJS()
  const first = model.pages[0] ?? { width: 960, height: 540, blocks: [], rtl: false, drawn: [] }
  const k = Math.min(1, MOST / Math.max(first.width, first.height))
  const slideW = Math.max(72, first.width * k)
  const slideH = Math.max(72, first.height * k)
  pres.defineLayout({ name: 'PDF', width: slideW / 72, height: slideH / 72 })
  pres.layout = 'PDF'
  pres.author = BRAND.name
  if (first.rtl) pres.rtlMode = true
  for (const page of model.pages) {
    const slide = pres.addSlide()
    const notes = notesOf(page).replace(CONTROL, '')
    if (notes) slide.addNotes(notes)
  }
  const media: Media[] = []
  const slides = model.pages.map((page) => {
    // A page of another size is scaled to fit the slide, centred.
    const s = Math.min(slideW / page.width, slideH / page.height)
    const sx = new SlideXml(media, s, (slideW - page.width * s) / 2, (slideH - page.height * s) / 2)
    return { sx, shapes: slideShapes(sx, page) }
  })
  return withShapes(pres, slides, media, keptFontsUsed())
}

/**
 * The deck pptxgenjs writes (masters, notes, one empty slide per `slides` entry), each slide given
 * its shapes and their pictures and links.
 */
export async function withShapes(pres: PptxGenJS, slides: Array<{ sx: SlideXml; shapes: string }>, media: Media[], fonts: KeptFont[] = []): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync((await pres.write({ outputType: 'nodebuffer' })) as Buffer)
  if (fonts.length) await embedFonts(zip, fonts)
  for (const [i, { sx, shapes }] of slides.entries()) {
    const slideName = `ppt/slides/slide${i + 1}.xml`
    const xml = await zip.file(slideName)!.async('string')
    zip.file(slideName, xml.replace('</p:spTree>', `${shapes}</p:spTree>`))
    if (sx.rels.length) {
      const relsName = `ppt/slides/_rels/slide${i + 1}.xml.rels`
      const rels = await zip.file(relsName)!.async('string')
      const extra = sx.rels
        .map((r) =>
          r.link
            ? `<Relationship Id="${r.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${esc(r.target)}" TargetMode="External"/>`
            : `<Relationship Id="${r.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${r.target}"/>`
        )
        .join('')
      zip.file(relsName, rels.replace('</Relationships>', `${extra}</Relationships>`))
    }
  }
  for (const m of media) zip.file(`ppt/media/${m.name}`, m.bytes)
  return new Uint8Array(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
}

/**
 * The PDF's own fonts runs were given (Keep original fonts, keepfonts.ts), embedded as PowerPoint
 * does: each an uncompressed EOT part (.fntdata) listed in presentation.xml's embeddedFontLst.
 */
async function embedFonts(zip: JSZip, fonts: KeptFont[]): Promise<void> {
  const presName = 'ppt/presentation.xml'
  const relsName = 'ppt/_rels/presentation.xml.rels'
  let pres = await zip.file(presName)!.async('string')
  let rels = await zip.file(relsName)!.async('string')
  let types = await zip.file('[Content_Types].xml')!.async('string')
  const list = fonts
    .map((f, i) => {
      const id = `rIdHonoFont${i + 1}`
      zip.file(`ppt/fonts/font${i + 1}.fntdata`, eotOf(f.ttf, f.name, f.fsType))
      rels = rels.replace('</Relationships>', `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/font${i + 1}.fntdata"/></Relationships>`)
      // charset is a signed byte: Arabic (0xB2) is -78 (178 made PowerPoint call the file corrupt).
      return `<p:embeddedFont><p:font typeface="${esc(f.name)}" charset="${f.latin ? 0 : -78}"/><p:regular r:id="${id}"/></p:embeddedFont>`
    })
    .join('')
  if (!types.includes('Extension="fntdata"')) types = types.replace('<Default ', '<Default Extension="fntdata" ContentType="application/x-fontdata"/><Default ')
  pres = pres.replace(/<p:presentation(?=[\s>])/, '<p:presentation embedTrueTypeFonts="1"')
  // The list goes after notesSz (the schema's order: ... sldSz, notesSz, smartTags, embeddedFontLst ...).
  pres = pres.replace(/(<p:notesSz[^>]*\/>|<\/p:notesSz>)/, `$1<p:embeddedFontLst>${list}</p:embeddedFontLst>`)
  zip.file(presName, pres)
  zip.file(relsName, rels)
  zip.file('[Content_Types].xml', types)
}
