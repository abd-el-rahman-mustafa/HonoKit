import type { DocInfo } from '@shared/ipc'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { csvRows, decodeText, textToHtml, xlsxToHtml } from '../src/main/createhtml'
import { createMany, type Steps } from '../src/main/createmany'
import { formatNumber } from '../src/main/numberformat'

/** Create PDF without Office: what the sheet or text file shows is what is printed (docs/decisions.md §160). */

let folder = ''
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'create-'))
})
afterAll(() => rmSync(folder, { recursive: true, force: true }))

/** The table's cells as printed. */
const cells = (html: string): string[][] => [...html.matchAll(/<tr>(.*?)<\/tr>/gs)].map((r) => [...r[1]!.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((c) => c[1]!))

async function sheet(fill: (s: ExcelJS.Worksheet) => void, book = new ExcelJS.Workbook()): Promise<string> {
  fill(book.addWorksheet('Sheet'))
  const path = join(folder, 'book.xlsx')
  await book.xlsx.writeFile(path)
  return xlsxToHtml(path)
}

describe('Excel to PDF without Office', () => {
  it('keeps every column when one between them is empty, and drops empty ones at the end', async () => {
    const html = await sheet((s) => {
      s.getCell('A1').value = 'Name'
      s.getCell('C1').value = 'City'
      s.getCell('D1').value = 'Last'
      s.getCell('A2').value = 'Sara'
      s.getCell('H2').font = { bold: true }
    })
    expect(cells(html)).toEqual([
      ['Name', '', 'City', 'Last'],
      ['Sara', '', '', '']
    ])
  })

  it('shows dates, percentages and amounts as the cell does, formulas too', async () => {
    const date = new Date(Date.UTC(2026, 0, 5))
    const html = await sheet((s) => {
      const put = (at: string, value: ExcelJS.CellValue, numFmt?: string): void => {
        s.getCell(at).value = value
        if (numFmt) s.getCell(at).numFmt = numFmt
      }
      put('A1', date, 'dd/mm/yyyy')
      put('B1', date, 'mm-dd-yy')
      put('C1', 0.15, '0%')
      put('D1', 1234.5, '#,##0.00')
      put('E1', 0.1 + 0.2)
      put('F1', { formula: 'A1', result: date }, 'd mmmm yyyy')
      put('G1', { formula: 'C1/2', result: 0.075 }, '0.0%')
      put('H1', true)
      put('I1', 'نص')
      put('J1', new Date(Date.UTC(2026, 0, 5, 14, 30)), 'dd/mm/yyyy h:mm AM/PM')
      put('K1', { error: '#REF!' } as ExcelJS.CellValue)
    })
    expect(cells(html)[0]).toEqual(['05/01/2026', '05/01/2026', '15%', '1,234.50', '0.3', '5 January 2026', '7.5%', 'TRUE', 'نص', '05/01/2026 2:30 PM', '#REF!'])
    expect(html).not.toContain('GMT')
  })
})

describe('a number format', () => {
  it('shows numbers', () => {
    const cases: Array<[number, string, string]> = [
      [1234567.891, '#,##0', '1,234,568'],
      [1234567.891, '#,##0.0,,"M"', '1.2M'],
      [-1234.5, '#,##0.00', '-1,234.50'],
      [-1234.5, '#,##0.00_);[Red](#,##0.00)', '(1,234.50)'],
      [0, '#,##0;-#,##0;"-"', '-'],
      [1.005, '0.00', '1.01'],
      [1.5, '0.##', '1.5'],
      [0.5, '#.00', '.50'],
      [-0.001, '0.00', '0.00'],
      [5, '000', '005'],
      [971501234567, '+000-00-0000000', '+971-50-1234567'],
      [1250, '[$AED] #,##0.00', 'AED 1,250.00'],
      [1250, '#,##0.00\\ "د.إ"', '1,250.00 د.إ'],
      [12345, '0.00E+00', '1.23E+04'],
      [99999, '0.0E+00', '1.0E+05'],
      [0.75, '# ?/?', '0.75'],
      [12345678901234, 'General', '12345678901234'],
      [42, '@', '42'],
      [1000, '#,##0', '1,000'],
      [100, '#,##0', '100']
    ]
    for (const [value, format, shown] of cases) expect(formatNumber(value, format), `${value} ${format}`).toBe(shown)
  })

  it('shows dates and times', () => {
    // 5 January 2026, 14:07:09.
    const at = 46027 + (14 * 3600 + 7 * 60 + 9) / 86400
    const cases: Array<[number, string, string]> = [
      [at, 'yyyy-mm-dd', '2026-01-05'],
      [at, 'dd/mm/yyyy;@', '05/01/2026'],
      [at, 'd-mmm-yy', '5-Jan-26'],
      [at, 'hh:mm:ss', '14:07:09'],
      [at, 'mm:ss', '07:09'],
      [at, 'dddd', 'Monday'],
      [at, '[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy', 'Monday, 5 January 2026'],
      [at, 'yyyy"/"mm" h"', '2026/01 h'],
      [at, 'm/d/yy "h":mm', '05/01/2026 14:07'],
      [1.5, '[h]:mm', '36:00'],
      [10.5 / 24, 'h:mm', '10:30']
    ]
    for (const [value, format, shown] of cases) expect(formatNumber(value, format), format).toBe(shown)
    expect(formatNumber(at, '[$-ar-AE]d mmmm yyyy')).toBe('5 يناير 2026')
    expect(formatNumber(at, '[$-2000401]mmmm')).toBe('يناير')
  })
})

describe('CSV and text to PDF', () => {
  it('keeps commas, quotes and line breaks inside quotes in their cell', async () => {
    const path = join(folder, 'list.csv')
    writeFileSync(path, 'Name,Address\r\n"Ali, Omar","Street 1\nDubai"\r\n\r\n"He said ""yes""",5" pipe\r\n')
    expect(cells(await textToHtml(path))).toEqual([
      ['Name', 'Address'],
      ['Ali, Omar', 'Street 1<br>Dubai'],
      ['He said "yes"', '5" pipe']
    ])
    // A quote that never closes takes nothing with it.
    expect(csvRows('a,b\n"c,d\ne,f')).toEqual([['a', 'b'], ['"c', 'd'], ['e', 'f']])
  })

  it('reads UTF-8, a byte order mark, and Arabic saved in the Windows code page', async () => {
    const arabic = 'مرحبا بالعالم'
    const old = Uint8Array.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]) // مرحبا
    expect(decodeText(Buffer.from(arabic, 'utf8'))).toBe(arabic)
    expect(decodeText(Buffer.from(`\uFEFF${arabic}`, 'utf8'))).toBe(arabic)
    expect(decodeText(Buffer.from(`\uFEFF${arabic}`, 'utf16le'))).toBe(arabic)
    expect(decodeText(Buffer.from(`\uFEFF${arabic}`, 'utf16le').swap16())).toBe(arabic)
    expect(decodeText(old)).toBe('مرحبا')
    expect(decodeText(Buffer.from('Café', 'utf8'))).toBe('Café')
    for (const name of ['old.txt', 'old.csv']) {
      writeFileSync(join(folder, name), old)
      expect(await textToHtml(join(folder, name))).toContain('مرحبا')
    }
  })
})

describe('several files at once', () => {
  const closed: string[] = []
  const steps = (bad: string[], refused: string[] = [], merges = true): Steps => ({
    convert: async (path) => {
      if (bad.some((b) => path.endsWith(b))) throw new Error('damaged')
      return { bytes: new Uint8Array(), method: 'built-in', notes: ['note'] }
    },
    open: async (name) => (refused.includes(name) ? { ok: false, error: { code: 'corrupt', message: 'not a PDF' } } : { ok: true, value: { id: name, name } as DocInfo }),
    merge: async () => (merges ? { ok: true, value: { id: 'all', name: 'Combined.pdf' } as DocInfo } : { ok: false, error: { code: 'corrupt', message: 'no' } }),
    close: async (doc) => closed.push(doc.id)
  })
  const run = async (files: string[], combine: boolean, s: Steps): Promise<{ docs: string[]; failed: string[] } | string> => {
    const r = await createMany(files, combine, s)
    return r.ok ? { docs: r.value.docs.map((d) => d.name), failed: r.value.failed.map((f) => `${f.name}: ${f.reason}`) } : r.error.message
  }

  it('keeps the ones made and names those that failed', async () => {
    expect(await run(['a.docx', 'b.xlsx', 'c.txt', 'd.csv'], false, steps(['b.xlsx'], ['c.pdf']))).toEqual({ docs: ['a.pdf', 'd.pdf'], failed: ['b.xlsx: damaged', 'c.txt: not a PDF'] })
    expect(await run(['a.docx', 'b.xlsx', 'c.txt'], true, steps(['b.xlsx']))).toEqual({ docs: ['Combined.pdf'], failed: ['b.xlsx: damaged'] })
    expect(closed).toEqual(['a.pdf', 'c.pdf'])
  })

  it('leaves them apart when they cannot be joined, and is an error only when none was made', async () => {
    closed.length = 0
    expect(await run(['a.docx', 'c.txt'], true, steps([], [], false))).toEqual({ docs: ['a.pdf', 'c.pdf'], failed: [] })
    expect(closed).toEqual([])
    expect(await run(['b.xlsx'], false, steps(['b.xlsx']))).toBe('b.xlsx: damaged')
  })
})
