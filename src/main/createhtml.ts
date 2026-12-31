import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { Cell } from 'exceljs'
import { formatNumber, serialOf } from './numberformat'

/** Word, Excel and text files as HTML for the built-in route of Create PDF (create.ts), which prints it. */

const escape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** A page around converted content: readable type, Arabic-capable fonts, each block's direction from its own text. */
function page(body: string, title: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title><style>
    body { font-family: 'Segoe UI', Tahoma, Arial, sans-serif; font-size: 11pt; line-height: 1.45; color: #111; margin: 0; }
    h1 { font-size: 20pt } h2 { font-size: 16pt } h3 { font-size: 13pt }
    table { border-collapse: collapse; margin: 8pt 0; max-width: 100% }
    td, th { border: 0.5pt solid #999; padding: 3pt 6pt; vertical-align: top; font-size: 10pt }
    img { max-width: 100% }
    pre { white-space: pre-wrap; font-family: 'Segoe UI', Tahoma, Arial, sans-serif; margin: 0 }
    .sheet { page-break-before: always } .sheet:first-of-type { page-break-before: auto }
    .sheet h2 { font-size: 13pt; margin: 0 0 6pt }
  </style></head><body dir="auto">${body}</body></html>`
}

/** Paragraphs, headings, list items and cells take their direction from their first letter. */
const autoDirection = (html: string): string => html.replace(/<(p|h[1-6]|li|td|th)(\s|>)/g, '<$1 dir="auto"$2')

export async function docxToHtml(path: string): Promise<string> {
  const mammoth = await import('mammoth')
  const r = await mammoth.convertToHtml({ path })
  return page(autoDirection(r.value), basename(path))
}

/** What a cell shows, and whether it is a number or a date (set against the end of its cell). */
function shownIn(cell: Cell): { text: string; numeric: boolean } {
  let value: unknown = cell.value
  if (value && typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) value = (value as { result?: unknown }).result ?? ''
  if (value instanceof Date) value = serialOf(value)
  if (typeof value === 'number' && Number.isFinite(value)) return { text: formatNumber(value, cell.numFmt), numeric: true }
  if (typeof value === 'boolean') return { text: value ? 'TRUE' : 'FALSE', numeric: false }
  if (value && typeof value === 'object' && 'error' in value) return { text: String(value.error), numeric: false }
  return { text: typeof value === 'string' ? value : (cell.text ?? ''), numeric: false }
}

export async function xlsxToHtml(path: string): Promise<string> {
  const ExcelJS = (await import('exceljs')).default
  const book = new ExcelJS.Workbook()
  await book.xlsx.readFile(path)
  const parts: string[] = []
  book.eachSheet((sheet) => {
    const rows: Array<Array<{ text: string; numeric: boolean }>> = []
    // Up to the last column that shows something: an empty column between two others keeps its place.
    let last = 0
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const cells: Array<{ text: string; numeric: boolean }> = []
      row.eachCell({ includeEmpty: false }, (cell, c) => {
        const shown = shownIn(cell)
        cells[c] = shown
        if (shown.text.trim()) last = Math.max(last, c)
      })
      rows.push(cells)
    })
    const html = rows.map((cells) => {
      const line = Array.from({ length: last }, (_, k) => cells[k + 1] ?? { text: '', numeric: false })
      return `<tr>${line.map(({ text, numeric }) => `<td${numeric ? ' style="text-align:end"' : ''}>${escape(text)}</td>`).join('')}</tr>`
    })
    if (rows.length) parts.push(`<section class="sheet"${sheet.views?.[0]?.rightToLeft ? ' dir="rtl"' : ''}><h2 dir="auto">${escape(sheet.name)}</h2><table>${html.join('')}</table></section>`)
  })
  return page(autoDirection(parts.join('')), basename(path))
}

/**
 * A text file's letters: as its byte order mark says, else UTF-8 when every byte of it is, else
 * Windows' Arabic code page, in which older Arabic programs (and Excel's CSV) save.
 */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1256').decode(bytes)
  }
}

/** The rows of a CSV file: commas, line breaks and doubled quotes inside quotes belong to the cell. */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [[]]
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quoted) {
      if (c !== '"') cell += c
      else if (text[i + 1] === '"') cell += text[++i]
      else quoted = false
    } else if (c === '"' && !cell.trim()) {
      quoted = true
      cell = ''
    } else if (c === ',' || c === '\n' || c === '\r') {
      rows[rows.length - 1]!.push(cell)
      cell = ''
      if (c === ',') continue
      if (c === '\r' && text[i + 1] === '\n') i++
      rows.push([])
    } else cell += c
  }
  rows[rows.length - 1]!.push(cell)
  // A quote that never closes is no quote: the lines stay lines, and nothing is lost.
  const read = quoted ? text.split(/\r\n?|\n/).map((l) => l.split(',')) : rows
  return read.filter((r) => r.some((c) => c.trim()))
}

export async function textToHtml(path: string): Promise<string> {
  const text = decodeText(new Uint8Array(await readFile(path)))
  if (extname(path).toLowerCase() === '.csv') {
    const rows = csvRows(text).map((r) => `<tr>${r.map((c) => `<td>${escape(c).replace(/\r\n?|\n/g, '<br>')}</td>`).join('')}</tr>`)
    return page(autoDirection(`<table>${rows.join('')}</table>`), basename(path))
  }
  const paragraphs = text.split(/\r?\n\s*\r?\n/).map((p) => `<pre dir="auto">${escape(p)}</pre><br>`)
  return page(paragraphs.join(''), basename(path))
}
