import { BRAND } from '@shared/brand'
import ExcelJS from 'exceljs'
import type { StyledLine } from '../paragraphs'
import { unreadable, withoutUnmapped } from '../text'
import { asChosen, type BuildOptions, type PageLines } from './build'
import { asWestern } from './digitshapes'
import type { DocModel, TableBlock } from './model'

/**
 * The document as an Excel workbook (research §4.3, §7), as Acrobat's Export to Excel:
 *  - 'page' (default): one worksheet per page. Ruled tables keep their grid; every other line
 *    is a row, split into cells where its words are far apart (a column gap), and the cells
 *    of the whole page are lined up into columns by where they lie over each other.
 *  - 'tables': one worksheet per ruled table only.
 * Amounts ("1,200", "١٢٫٥", "15%", "(300)") become numbers Excel can add up; phone numbers, codes
 * and long IDs stay as printed (asNumber). An Arabic page is a right-to-left sheet, its columns
 * read from the right.
 */

export type XlsxMode = 'page' | 'tables'

type Box = [number, number, number, number]

/** What goes into a cell: its text, and the number it stands for. */
interface Value {
  text: string
  number: ReturnType<typeof asNumber>
}

interface Cell extends Value {
  /** Where the cell starts and ends, in reading direction: from the page's left, or on an RTL page from its right (negative). */
  from: number
  to: number
}

/** A line with its letters in reading order: as the other writers read it, Arabic-Indic digits and all (MuPDF's own lines give "٢٠٢٦" as "٦٢٠٢"). */
type SheetLine = StyledLine & { glyphs: NonNullable<StyledLine['glyphs']> }

type TextChoices = Pick<BuildOptions, 'removeTatweel' | 'digits'> & Pick<DocModel, 'westernDigits'>

interface Row {
  y: number
  cells: Cell[]
  /** A row from a ruled table: its cells are already in their columns. */
  grid?: Value[]
}

const ARABIC = /[؀-ۿ]/

/** A line's pieces separated by a gap much wider than a word space. */
function splitLine(line: SheetLine, rtl: boolean, choices: TextChoices): Cell[] {
  const glyphs = line.glyphs.filter((g) => g.c.trim() !== '').sort((a, b) => a.box[0] - b.box[0])
  if (glyphs.length === 0) return []
  const height = line.box[3] - line.box[1]
  const pieces: Array<{ x0: number; x1: number; glyphs: typeof glyphs }> = []
  for (const g of glyphs) {
    const last = pieces[pieces.length - 1]
    if (last && g.box[0] - last.x1 < Math.max(height * 1.1, 6)) {
      last.glyphs.push(g)
      last.x1 = Math.max(last.x1, g.box[2])
    } else pieces.push({ x0: g.box[0], x1: g.box[2], glyphs: [g] })
  }
  // Each piece's text in the line's own (logical) order: take it from the line's text by the glyphs it holds.
  const order = new Map(line.glyphs.map((g, i) => [g, i]))
  const cells = pieces.map((p) => {
    const idx = p.glyphs.map((g) => order.get(g)!).sort((a, b) => a - b)
    const own = line.glyphs.slice(idx[0]!, idx[idx.length - 1]! + 1)
    const tidy = (text: string): string => withoutUnmapped(text).replace(/\s+/g, ' ').trim()
    const coded = tidy(own.map((g) => g.c).join(''))
    // The number from the letters as coded, whose decimal mark is certain; the text as the page shows it.
    return { text: asChosen(tidy(shownText(own, choices.westernDigits)), choices), number: asNumber(coded), from: rtl ? -p.x1 : p.x0, to: rtl ? -p.x0 : p.x1 }
  })
  // A piece that was only letters the file maps to nothing (§68) is no cell.
  return (rtl ? cells.reverse() : cells).filter((c) => c.text)
}

/** The letters as printed: Arabic-Indic codes a font draws as Western digits are Western, as in ruled tables. */
function shownText(glyphs: SheetLine['glyphs'], fonts: DocModel['westernDigits']): string {
  if (!fonts?.size) return glyphs.map((g) => g.c).join('')
  const runs: Array<{ font: string; text: string }> = []
  for (const g of glyphs) {
    const last = runs[runs.length - 1]
    if (last && last.font === g.font) last.text += g.c
    else runs.push({ font: g.font, text: g.c })
  }
  return runs.map((r) => (fonts.has(r.font) ? asWestern(r.text, fonts.get(r.font)!) : r.text)).join('')
}

/** Digits in one piece, or in groups of three set apart by spaces or by commas (or as in India: "12,34,567"). */
const AMOUNT = /^(?:\d+|\d{1,3}(?: \d{3})+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d+)?$/

/**
 * "1,200" / "1 250 000" / "١٬٢٠٠" / "12.5%" / "(300)" → a number; otherwise null, and the cell keeps
 * its text. A number would lose what these say: a leading zero ("007", "050 123 4567"), digits side
 * by side that are not thousands ("2025 2026", "12,50"), and more digits than Excel holds (15).
 */
export function asNumber(text: string): { value: number; percent: boolean } | null {
  let t = text.trim().replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
  t = t.replace(/٫/g, '.').replace(/٬/g, ',').replace(/\s/g, ' ')
  const bracketed = /^\((.*)\)$/.exec(t)
  if (bracketed) t = bracketed[1]!.trim()
  const negative = !!bracketed || t.startsWith('-')
  if (!bracketed) t = t.replace(/^- ?/, '')
  const percent = /[%٪]$/.test(t)
  t = t.replace(/ ?[%٪]$/, '')
  if (!AMOUNT.test(t) || /^0[\d ,]/.test(t) || t.replace(/\D/g, '').length > 15) return null
  const v = Number(t.replace(/[ ,]/g, '')) * (negative ? -1 : 1)
  return { value: percent ? v / 100 : v, percent }
}

function inside(box: Box, line: StyledLine): boolean {
  const cx = (line.box[0] + line.box[2]) / 2
  const cy = (line.box[1] + line.box[3]) / 2
  return cx >= box[0] && cx <= box[2] && cy >= box[1] && cy <= box[3]
}

/** The page's lines a sheet can hold: readable text, no display letters an inch tall. */
export const sheetLines = (page: PageLines): SheetLine[] =>
  [...page.lines, ...page.unreadable, ...page.turned].filter((l): l is SheetLine => !!l.glyphs && l.box[3] - l.box[1] < 72 && !unreadable(l.text))

const valueOf = (text: string): Value => ({ text, number: asNumber(text) })

const tableText = (t: TableBlock): Value[][] =>
  t.rows.map((row) => {
    const out: Value[] = []
    for (const c of row) {
      out.push(valueOf(c.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('\n')))
      for (let k = 1; k < c.span; k++) out.push(valueOf(''))
    }
    return out
  })

/** A column of a page without rules: the stretch its cells cover, and the rows that have a cell in it. */
interface Column {
  from: number
  to: number
  cells: Map<Row, Cell>
}

/**
 * The page's columns, found from how its cells lie over each other: amounts lined up on their right
 * edge start at different places but share one stretch of the page, and so do centred headings.
 * Rows of several cells make the columns, narrow cells first (a wide one reaches over its
 * neighbours); a row's cells never share a column. A line on its own (a title, a sentence) then goes
 * to the first column it lies over, changing none.
 */
function columnsOf(rows: Row[]): Column[] {
  const columns: Column[] = []
  const width = (c: { from: number; to: number }): number => Math.max(0.1, c.to - c.from)
  const shared = (a: { from: number; to: number }, b: { from: number; to: number }): number => (Math.min(a.to, b.to) - Math.max(a.from, b.from)) / Math.min(width(a), width(b))
  const byWidth = (some: Row[]): Array<{ row: Row; cell: Cell }> => some.flatMap((row) => row.cells.map((cell) => ({ row, cell }))).sort((a, b) => width(a.cell) - width(b.cell))
  const lone = (r: Row): boolean => r.cells.length === 1
  for (const { row, cell } of [...byWidth(rows.filter((r) => !lone(r))), ...byWidth(rows.filter(lone))]) {
    const over = columns.filter((c) => !c.cells.has(row)).map((column) => ({ column, share: shared(column, cell) })).filter((o) => o.share >= 0.3)
    if (!over.length) {
      // Printed over another cell of its row (a shadow, a double strike): no column of its own.
      if (columns.some((c) => c.cells.has(row) && shared(c.cells.get(row)!, cell) > 0.5)) continue
      columns.push({ from: cell.from, to: cell.to, cells: new Map([[row, cell]]) })
      continue
    }
    const best = Math.max(...over.map((o) => o.share))
    const home = over.filter((o) => o.share >= best * 0.6).map((o) => o.column).sort((x, y) => x.from - y.from)[0]!
    if (lone(row)) {
      home.cells.set(row, cell)
      continue
    }
    // Two columns it lies over that never have a cell in the same row are one: a short amount and a
    // short heading at the two ends of a longer amount. Otherwise it reaches over real neighbours
    // (a heading above two columns), and widens neither.
    const others = over.map((o) => o.column).filter((c) => c !== home)
    const met = [home, ...others].flatMap((c) => [...c.cells.keys()])
    home.cells.set(row, cell)
    if (new Set(met).size < met.length) continue
    for (const o of others) {
      for (const [r, c] of o.cells) home.cells.set(r, c)
      columns.splice(columns.indexOf(o), 1)
    }
    home.from = Math.min(home.from, cell.from, ...others.map((o) => o.from))
    home.to = Math.max(home.to, cell.to, ...others.map((o) => o.to))
  }
  return columns.sort((a, b) => a.from - b.from)
}

function fill(sheet: ExcelJS.Worksheet, rows: Array<Array<Value | undefined>>, rtl: boolean): void {
  rows.forEach((cells, r) => {
    for (const [c, value] of cells.entries()) {
      if (!value?.text) continue
      const { text, number: n } = value
      const cell = sheet.getCell(r + 1, c + 1)
      if (n) {
        cell.value = n.value
        if (n.percent) cell.numFmt = '0.##%'
        else if (/[,٬]/.test(text)) cell.numFmt = '#,##0.##'
      } else {
        cell.value = text
        if (ARABIC.test(text)) cell.alignment = { readingOrder: 'rtl', horizontal: 'right', wrapText: true, vertical: 'top' }
        else cell.alignment = { wrapText: true, vertical: 'top' }
      }
    }
  })
  // Columns wide enough for their text, within reason.
  const widths: number[] = []
  for (const cells of rows) for (const [c, v] of cells.entries()) widths[c] = Math.max(widths[c] ?? 6, Math.min(60, Math.max(...(v?.text ?? '').split('\n').map((l) => l.length)) + 2))
  widths.forEach((w, c) => (sheet.getColumn(c + 1).width = w))
  if (rtl) sheet.views = [{ rightToLeft: true }]
}

/** `pageLines`: the lines the model was made from, read with their letters (`glyphs`). */
export async function writeXlsx(model: DocModel, pageLines: PageLines[], mode: XlsxMode, options: Pick<BuildOptions, 'removeTatweel' | 'digits'>): Promise<Uint8Array> {
  const book = new ExcelJS.Workbook()
  book.creator = BRAND.name
  const choices: TextChoices = { ...options, ...(model.westernDigits ? { westernDigits: model.westernDigits } : {}) }
  let tableCount = 0
  model.pages.forEach((page, pi) => {
    const tables = page.blocks.filter((b): b is TableBlock => b.kind === 'table')
    if (mode === 'tables') {
      for (const t of tables) fill(book.addWorksheet(`Table ${++tableCount}`), tableText(t), t.rtl)
      return
    }
    const rtl = page.rtl
    const lines = sheetLines(pageLines[pi]!).filter((l) => !tables.some((t) => inside(t.box, l)))
    const rows: Row[] = []
    // Lines on the same baseline (MuPDF splits a row at a wide gap) are one row.
    for (const l of [...lines].sort((a, b) => a.box[1] - b.box[1])) {
      const cells = splitLine(l, rtl, choices)
      if (cells.length === 0) continue
      const mid = (l.box[1] + l.box[3]) / 2
      const same = rows.find((r) => !r.grid && Math.abs(r.y - mid) < (l.box[3] - l.box[1]) * 0.45)
      if (same) same.cells.push(...cells)
      else rows.push({ y: mid, cells })
    }
    for (const t of tables) tableText(t).forEach((grid, i) => rows.push({ y: t.box[1] + i * 0.01, cells: [], grid }))
    rows.sort((a, b) => a.y - b.y)
    const columns = columnsOf(rows)
    const at = new Map(columns.flatMap((column, i) => [...column.cells.values()].map((cell) => [cell, i] as const)))
    const grid = rows.map((r): Array<Value | undefined> => {
      if (r.grid) return r.grid
      const out: Array<Value | undefined> = []
      // In reading order, whatever the columns: a cell never lands before the one it follows.
      for (const c of r.cells.sort((a, b) => a.from - b.from)) out[Math.max(at.get(c) ?? 0, out.length)] = c
      return Array.from(out)
    })
    fill(book.addWorksheet(`Page ${pageLines[pi]!.index + 1}`), grid, rtl)
  })
  if (book.worksheets.length === 0) book.addWorksheet('Sheet 1')
  return new Uint8Array(await book.xlsx.writeBuffer())
}
