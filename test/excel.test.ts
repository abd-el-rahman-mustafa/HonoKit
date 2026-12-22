import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { beginText, endText, moveText, PDFDocument, PDFHexString, PDFName, setFontAndSize, showText, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib'
import { embedFace } from '@engine/fonts'
import { exportOffice, type ExportOptions } from '@engine/office'
import { asNumber } from '@engine/office/xlsx'
import { free, mupdf, openPdf } from '@engine/mupdf'
import { applyOperation } from '@ops/index'
import { makePng } from './fixtures'

const BASE = { removeTatweel: true, digits: 'keep' as const, pageBreaks: false, pictureFolder: 'pictures', format: 'xlsx' as const }

type Value = string | number | null

/** The first sheet's cells, row by row, as exceljs reads them back. */
async function cellsOf(bytes: Uint8Array, options: Partial<ExportOptions> = {}): Promise<{ rows: Value[][]; rtl: boolean }> {
  const r = await exportOffice(bytes, { ...BASE, ...options })
  const book = new ExcelJS.Workbook()
  await book.xlsx.load(Buffer.from(r.bytes) as never)
  const sheet = book.worksheets[0]!
  const rows: Value[][] = []
  for (let i = 1; i <= sheet.rowCount; i++) rows.push(Array.from({ length: sheet.columnCount }, (_, c) => (sheet.getCell(i, c + 1).value as Value) ?? null))
  return { rows, rtl: !!sheet.views?.[0]?.rightToLeft }
}

async function onePage(draw: (page: PDFPage, latin: PDFFont, arabic: PDFFont) => void): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const latin = await pdf.embedFont(StandardFonts.Helvetica)
  const arabic = await embedFace(pdf, 'arabic')
  draw(pdf.addPage([595, 842]), latin, arabic)
  return new Uint8Array(await pdf.save())
}

type Edge = 'left' | 'right' | 'centre'

/** A table without rules: each column's text against the edge given for it, at `at[k]`. */
const table = (rows: string[][], at: number[], edges: Edge[], arabicText = false, size = 11): Promise<Uint8Array> =>
  onePage((page, latin, arabic) => {
    const font = arabicText ? arabic : latin
    rows.forEach((row, i) =>
      row.forEach((text, k) => {
        if (!text) return
        const w = font.widthOfTextAtSize(text, size)
        const x = edges[k] === 'left' ? at[k]! : edges[k] === 'right' ? at[k]! - w : at[k]! - w / 2
        page.drawText(text, { x, y: 780 - i * 20, size, font })
      })
    )
  })

describe('Excel: what is a number', () => {
  it('keeps as text what is not an amount', () => {
    for (const text of ['050 123 4567', '2025 2026', '007', '00', '-007', '01.5', '12345678901234567', '784199012345671234', '1 2', '12 50', '1 250 00', '1234 567', '1,25', '12,50', '1,2,3', '1,2500', '1 250,000', '1.234.567', '(300', '300)', '-(300)', '٠٥٠ ١٢٣ ٤٥٦٧', '٠٠٧', '٢٠٢٥ ٢٠٢٦', '12:30', '3/4', '', '-', '%'])
      expect(asNumber(text), text).toBeNull()
  })

  it('reads amounts as numbers', () => {
    const cases: Array<[string, number, boolean?]> = [
      ['1,250.50', 1250.5],
      ['1 250 000', 1250000],
      ['1 250.75', 1250.75],
      ['12,345,678', 12345678],
      ['0', 0],
      ['0.5', 0.5],
      ['-0.25', -0.25],
      ['0%', 0, true],
      ['2026', 2026],
      ['-1,200', -1200],
      ['- 1,200', -1200],
      ['(300)', -300],
      ['(1,250.50)', -1250.5],
      ['15%', 0.15, true],
      ['12.5 %', 0.125, true],
      ['(5%)', -0.05, true],
      ['١٬٢٠٠', 1200],
      ['١٢٫٥', 12.5],
      ['١٥٪', 0.15, true],
      ['۱۲۳', 123],
      ['123456789012345', 123456789012345],
      ['0.1234567890123', 0.1234567890123]
    ]
    for (const [text, value, percent = false] of cases) expect(asNumber(text), text).toEqual({ value: expect.closeTo(value, 12), percent })
    // The spaces printed between thousands may be no-break ones, wide or narrow.
    for (const space of [0xa0, 0x202f, 0x2009]) expect(asNumber(['1', '250', '000'].join(String.fromCharCode(space)))).toEqual({ value: 1250000, percent: false })
  })

  it('writes phone numbers, codes and long IDs as printed', async () => {
    const bytes = await table(
      [
        ['Phone', 'Code', 'ID', 'Amount'],
        ['050 123 4567', '007', '12345678901234567', '1,250.50']
      ],
      [50, 180, 260, 440],
      ['left', 'left', 'left', 'left']
    )
    expect((await cellsOf(bytes)).rows[1]).toEqual(['050 123 4567', '007', '12345678901234567', 1250.5])
  })
})

describe('Excel: a scan', () => {
  it('is refused with the message about text recognition, in both sheet modes', async () => {
    const pdf = await PDFDocument.create()
    const image = await pdf.embedPng(makePng(120, 160))
    pdf.addPage([595, 842]).drawImage(image, { x: 0, y: 0, width: 595, height: 842 })
    const scan = new Uint8Array(await pdf.save())
    await expect(exportOffice(scan, BASE)).rejects.toThrow(/OCR/)
    await expect(exportOffice(scan, { ...BASE, sheets: 'tables' })).rejects.toThrow(/OCR/)
  })

  it('is still made when only some pages are pictures', async () => {
    const pdf = await PDFDocument.create()
    const image = await pdf.embedPng(makePng(120, 160))
    pdf.addPage([595, 842]).drawImage(image, { x: 0, y: 0, width: 595, height: 842 })
    pdf.addPage([595, 842]).drawText('Some words', { x: 60, y: 700, size: 12, font: await pdf.embedFont(StandardFonts.Helvetica) })
    expect((await exportOffice(new Uint8Array(await pdf.save()), BASE)).pages).toBe(2)
  })
})

describe('Excel: digits and tatweel outside ruled tables', () => {
  /** Digits left to right on the page, as every producer draws them (pdf-lib alone would turn Arabic-Indic ones round). */
  const digits = (page: PDFPage, font: PDFFont, text: string, x: number, y: number): void => {
    for (const c of text) {
      page.drawText(c, { x, y, size: 14, font })
      x += font.widthOfTextAtSize(c, 14)
    }
  }
  const page = (): Promise<Uint8Array> =>
    onePage((p, _latin, arabic) => {
      const right = (text: string, x: number, y: number): void => p.drawText(text, { x: x - arabic.widthOfTextAtSize(text, 14), y, size: 14, font: arabic })
      right('الشركـــة العربية', 540, 760)
      right('غرفة ', 540, 720)
      digits(p, arabic, '٢٠٥', 540 - arabic.widthOfTextAtSize('غرفة ٢٠٥', 14), 720)
      right('المبلغ', 540, 680)
      digits(p, arabic, '١٬٢٥٠٫٧٥', 300, 680)
    })

  it('follow the options', async () => {
    expect((await cellsOf(await page())).rows[2]).toEqual(['المبلغ', 1250.75])
    const all = async (o: Partial<ExportOptions>): Promise<string> => (await cellsOf(await page(), o)).rows.flat().join('|')
    const tatweel = String.fromCharCode(0x640)
    expect(await all({ removeTatweel: true })).toContain('الشركة العربية')
    expect(await all({ removeTatweel: false })).toContain(tatweel)
    expect(await all({ digits: 'western' })).toContain('205')
    expect(await all({ digits: 'keep' })).toContain('٢٠٥')
    const latin = await onePage((p, font) => p.drawText('Room 205', { x: 60, y: 760, size: 14, font }))
    expect((await cellsOf(latin, { digits: 'arabic' })).rows).toEqual([['Room ٢٠٥']])
  })
})

describe('Excel: a font that draws Arabic-Indic codes as Western digits', () => {
  it('gives the text as printed, and the number its codes say', async () => {
    // As Gulf newspapers set numbers: the text says ٢٠٥ and ١٫٢, the page shows 205 and 1,2.
    const pdf = await PDFDocument.create()
    const page = pdf.addPage([400, 200])
    const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Digits def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <2C> <066B> endbfchar 1 beginbfrange <30> <39> <0660> endbfrange endcmap CMapName currentdict /CMap defineresource pop end end'
    const toUnicode = pdf.context.register(pdf.context.stream(cmap))
    page.node.setFontDictionary(PDFName.of('FW'), pdf.context.register(pdf.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding', ToUnicode: toUnicode })))
    const put = (text: string, x: number, y: number): void => page.pushOperators(beginText(), setFontAndSize('FW', 16), moveText(x, y), showText(PDFHexString.of(Buffer.from(text, 'latin1').toString('hex'))), endText())
    put('Room 205', 40, 150)
    put('1,2', 250, 150)
    put('Room 746', 40, 110)
    put('38', 250, 110)
    const bytes = new Uint8Array(await pdf.save())
    // Arabic-Indic codes make it an Arabic page: read from the right.
    expect((await cellsOf(bytes)).rows).toEqual([[1.2, 'Room 205'], [38, 'Room 746']])
  })
})

describe('Excel: columns of a table without rules', () => {
  it('keeps right-aligned amounts of any length in one column, under left-aligned headings too', async () => {
    const rows = [
      ['Item', 'Qty', 'Amount'],
      ['Paper', '10', '1,250.50'],
      ['Ink for printers', '3', '5'],
      ['Large desk', '1,200', '12,345,678.00']
    ]
    const expected = [
      ['Item', 'Qty', 'Amount'],
      ['Paper', 10, 1250.5],
      ['Ink for printers', 3, 5],
      ['Large desk', 1200, 12345678]
    ]
    expect((await cellsOf(await table(rows, [60, 300, 500], ['left', 'right', 'right']))).rows).toEqual(expected)
    const mixed = await onePage((page, font) => {
      const put = (t: string, x: number, y: number, right = false): void => page.drawText(t, { x: right ? x - font.widthOfTextAtSize(t, 10) : x, y, size: 10, font })
      put('Item', 60, 780)
      put('Amount', 440, 780)
      ;[['Paper', '7'], ['Ink', '1,250.50'], ['Desk', '99']].forEach(([name, amount], i) => {
        put(name!, 60, 760 - i * 20)
        put(amount!, 500, 760 - i * 20, true)
      })
    })
    expect((await cellsOf(mixed)).rows).toEqual([['Item', 'Amount'], ['Paper', 7], ['Ink', 1250.5], ['Desk', 99]])
  })

  it('does the same on an Arabic page, read from the right', async () => {
    const rows = [
      ['الصنف', 'العدد', 'المبلغ'],
      ['ورق', '10', '1,250.50'],
      ['حبر للطابعات', '3', '5'],
      ['مكتب كبير', '1,200', '12,345,678.00']
    ]
    for (const edges of [['right', 'left', 'left'], ['right', 'right', 'right'], ['right', 'centre', 'centre']] as Edge[][]) {
      const sheet = await cellsOf(await table(rows, [535, 330, 170], edges, true))
      expect(sheet.rtl).toBe(true)
      expect(sheet.rows, edges.join()).toEqual([
        ['الصنف', 'العدد', 'المبلغ'],
        ['ورق', 10, 1250.5],
        ['حبر للطابعات', 3, 5],
        ['مكتب كبير', 1200, 12345678]
      ])
    }
  })

  it('is not disturbed by a title, a sentence, a heading over two columns or an empty cell', async () => {
    const rows = [
      ['', '', 'First half of the year', ''],
      ['Region', 'Q1', 'Q2', 'Q3'],
      ['Dubai', '1,200', '', '3'],
      ['Sharjah', '9', '1,250,000', '3,000']
    ]
    const bytes = await onePage((page, font) => {
      const put = (t: string, x: number, y: number): void => page.drawText(t, { x, y, size: 11, font })
      put('Quarterly sales of the company by region, all figures in dirhams', 130, 800)
      rows.forEach((row, i) => row.forEach((t, k) => t && put(t, k === 0 ? 60 : [0, 300, 400, 500][k]! - font.widthOfTextAtSize(t, 11), 780 - i * 20)))
      put('The figures above were checked by the finance team before printing.', 60, 680)
    })
    const sheet = (await cellsOf(bytes)).rows
    expect(sheet.slice(2, 5)).toEqual([
      ['Region', 'Q1', 'Q2', 'Q3'],
      ['Dubai', 1200, null, 3],
      ['Sharjah', 9, 1250000, 3000]
    ])
    // Each of the lines is still there, once, in a cell of its own.
    expect(sheet[0]!.filter(Boolean)).toEqual(['Quarterly sales of the company by region, all figures in dirhams'])
    expect(sheet[1]!.filter(Boolean)).toEqual(['First half of the year'])
    expect(sheet[5]!.filter(Boolean)).toEqual(['The figures above were checked by the finance team before printing.'])
  })
})

describe('Excel: a photo of a table', () => {
  it('gives rows and columns once its text is recognised, though it has no ruled tables', async () => {
    const rows = [
      ['Item', 'Quantity', 'Price'],
      ['Paper', '10', '1,250'],
      ['Printer', '3', '75.50'],
      ['Desk', '12', '18,400']
    ]
    const page = openPdf(await table(rows, [60, 330, 500], ['left', 'right', 'right'], false, 16))
    const pix = page.loadPage(0).toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceRGB, false, true)
    const png = pix.asPNG()
    free(pix, page)
    const pdf = await PDFDocument.create()
    pdf.addPage([595, 842]).drawImage(await pdf.embedPng(png), { x: 0, y: 0, width: 595, height: 842 })
    const read = await applyOperation(new Uint8Array(await pdf.save()), { op: 'ocr' })
    expect((await cellsOf(read.bytes, { sheets: 'page' })).rows).toEqual([
      ['Item', 'Quantity', 'Price'],
      ['Paper', 10, 1250],
      ['Printer', 3, 75.5],
      ['Desk', 12, 18400]
    ])
  }, 120_000)
})
