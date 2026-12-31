import { describe, expect, it } from 'vitest'
import { PDFDocument, StandardFonts, type PDFFont } from 'pdf-lib'
import { embedFace } from '@engine/fonts'
import { free, mupdf, openPdf } from '@engine/mupdf'
import type { OcrEngine, PlacedChar, Reading, RgbaImage } from '@engine/ocr/engine'
import { numberStretches, readNumbersAgain } from '@engine/ocr/numbers'
import { visualToLogical } from '@engine/ocr/order'
import { extractLines, extractText, searchLines } from '@engine/text'
import { applyOperation } from '@ops/index'

/** Numbers beside Arabic words in a scan are read on their own (docs/decisions.md §164). */

/** A white line picture, 40 px tall, with black boxes for its ink: [left, right, top, bottom]. */
function drawing(width: number, ink: Array<[number, number, number, number]>): RgbaImage {
  const data = new Uint8Array(width * 40 * 4).fill(255)
  for (const [left, right, top, bottom] of ink)
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3)
  return { data, width, height: 40 }
}

/** `text` as a reading, its characters spread evenly from `left` to `right`. */
const placed = (text: string, left: number, right: number): PlacedChar[] => [...text].map((char, i) => ({ char, x: left + ((i + 0.5) / [...text].length) * (right - left) }))
const reading = (chars: PlacedChar[], confidence = 0.95): Reading => ({ text: visualToLogical(chars.map((c) => c.char).join('')), confidence, chars })

/** A recogniser that gives the answers it was told, in turn, and keeps the widths of what it was shown. */
function scripted(...answers: Array<[string, number?]>): OcrEngine & { widths: number[] } {
  const widths: number[] = []
  return {
    widths,
    detectLines: async () => [],
    read: async (line) => {
      const [text, confidence] = answers[widths.length] ?? ['']
      widths.push(line.width)
      return reading(placed(text, 0, line.width), confidence)
    },
    release: async () => {}
  }
}

const DIGIT_BOXES: Array<[number, number, number, number]> = [[100, 110, 10, 30], [113, 123, 10, 30], [126, 136, 10, 30]]
/** A word on each side of the three digits. */
const WORDS: Array<[number, number, number, number]> = [[10, 70, 10, 32], [170, 230, 10, 32]]

describe('numbers read again on their own', () => {
  it('finds ink the first reading passed over, and leaves words alone', () => {
    const line = drawing(240, [...WORDS, ...DIGIT_BOXES])
    const words = [...placed('مهرد', 10, 70), ...placed('غلبم', 170, 230)]
    const stretches = numberStretches(line, words)
    expect(stretches).toHaveLength(1)
    expect(stretches[0]).toMatchObject({ left: 100, right: 136 })
    // Cut with room around it, without touching the words.
    expect(stretches[0]!.from).toBeGreaterThan(70)
    expect(stretches[0]!.to).toBeLessThan(170)
    expect(numberStretches(drawing(240, WORDS), words)).toEqual([])
  })

  it('puts the number in its place and reads the words without it', async () => {
    const line = drawing(240, [...WORDS, ...DIGIT_BOXES])
    const engine = scripted(['109'], ['مهرد'], ['غلبملا'])
    const read = await readNumbersAgain(engine, line, reading([...placed('مهرد', 10, 70), ...placed('٥', 100, 136), ...placed('غلبم', 170, 230)]))
    expect(read.text.replace(/\s+/g, ' ')).toBe('المبلغ 109 درهم')
    expect(engine.widths).toHaveLength(3)
  })

  it('costs nothing on a line without numbers', async () => {
    const engine = scripted()
    const first = reading([...placed('مهرد', 10, 70), ...placed('غلبم', 170, 230)])
    expect(await readNumbersAgain(engine, drawing(240, WORDS), first)).toBe(first)
    expect(engine.widths).toEqual([])
  })

  it('does not take a waw joined to the number for a 9', async () => {
    // The waw: right of the digits, starting below their tops and hanging below their feet.
    const line = drawing(240, [...WORDS, ...DIGIT_BOXES, [139, 149, 18, 36]])
    const engine = scripted(['109'], ['مهرد'], ['و ةحيرملا'])
    await readNumbersAgain(engine, line, reading([...placed('مهرد', 10, 70), ...placed('1099', 100, 149), ...placed('غلبم', 170, 230)]))
    // The number is cut out before the waw: 36 px of digits and the room beside them.
    expect(engine.widths[0]).toBeLessThan(49)
    // A real 9 there stands as the other digits do, and stays.
    const nine = scripted(['1099'], ['مهرد'], ['غلبملا'])
    await readNumbersAgain(nine, drawing(240, [...WORDS, ...DIGIT_BOXES, [139, 149, 10, 30]]), reading([...placed('مهرد', 10, 70), ...placed('1099', 100, 149), ...placed('غلبم', 170, 230)]))
    expect(nine.widths[0]).toBeGreaterThan(49)
  })

  it('puts back a comma the recogniser passed over', async () => {
    // Between the second and the third digit, low and small.
    const line = drawing(240, [...WORDS, [100, 110, 10, 30], [113, 123, 10, 30], [125, 129, 25, 34], [131, 141, 10, 30]])
    const first = reading([...placed('مهرد', 10, 70), ...placed('121', 100, 141), ...placed('غلبم', 170, 230)])
    expect((await readNumbersAgain(scripted(['121'], ['نويلم'], ['ددع']), line, first)).text).toContain('12،1')
    // Read already: not twice.
    expect((await readNumbersAgain(scripted(['12,1'], ['نويلم'], ['ددع']), line, first)).text).toContain('12,1')
  })

  it('keeps Arabic-Indic digits the first reading saw, unless the second adds to them', async () => {
    const line = drawing(240, [...WORDS, ...DIGIT_BOXES])
    const first = (digits: string): Reading => reading([...placed('مهرد', 10, 70), ...placed(digits, 100, 136), ...placed('غلبم', 170, 230)])
    const again = (digits: string, seen: string): Promise<Reading> => readNumbersAgain(scripted([digits, 0.9], [digits, 0.8], ['مهرد'], ['غلبملا']), line, first(seen))
    expect((await again('٧٢٠٩', '٧٢،٩')).text).toContain('٧٢،٩')
    expect((await again('٢٠٤٧', '٢٤٧')).text).toContain('٢٠٤٧')
  })

  it('ignores an unsure reading, and one lone digit where only letters were seen', async () => {
    const line = drawing(240, [...WORDS, ...DIGIT_BOXES])
    const first = reading([...placed('مهرد', 10, 70), ...placed('غلبم', 170, 230)])
    expect(await readNumbersAgain(scripted(['109', 0.4]), line, first)).toBe(first)
    expect(await readNumbersAgain(scripted(['١'], ['١']), line, first)).toBe(first)
  })
})

it('a Western number keeps its commas in an Arabic line', () => {
  expect(visualToLogical('مهرد 2,370,259.82 غلبملا')).toBe('المبلغ 2,370,259.82 درهم')
  // A comma after a number is punctuation of the line.
  expect(visualToLogical('دمحم ،2026')).toBe('2026، محمد')
})

/** Pieces of an Arabic line, first one rightmost; Western digits are set in Helvetica, as many papers do. */
type Line = { y: number; pieces: Array<[string, number]> }

async function scan(lines: Line[]): Promise<Uint8Array> {
  const src = await PDFDocument.create()
  const helvetica = await src.embedFont(StandardFonts.Helvetica)
  const arabic = await embedFace(src, 'arabic')
  const page = src.addPage([595, 842])
  for (const { y, pieces } of lines) {
    let x = 535
    for (const [text, gap] of pieces) {
      const font: PDFFont = /[0-9]/.test(text) ? helvetica : arabic
      x -= font.widthOfTextAtSize(text, 14)
      page.drawText(text, { x, y, size: 14, font })
      x -= gap
    }
  }
  const drawn = openPdf(new Uint8Array(await src.save()))
  const pix = drawn.loadPage(0).toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceRGB, false, true)
  const png = pix.asPNG()
  free(pix, drawn)
  const out = await PDFDocument.create()
  out.addPage([595, 842]).drawImage(await out.embedPng(png), { x: 0, y: 0, width: 595, height: 842 })
  return new Uint8Array(await out.save())
}

describe('Recognize text on Arabic lines with numbers', () => {
  it('makes amounts, years, dates and phone numbers beside Arabic words findable', async () => {
    const lines: Line[] = [
      { y: 780, pieces: [['المبلغ الإجمالي', 5], ['2,370,259.82', 5], ['درهم إماراتي', 0]] },
      { y: 745, pieces: [['صدر القرار في عام', 5], ['1997', 5], ['عن مجلس الوزراء', 0]] },
      { y: 710, pieces: [['ينتهي العقد بتاريخ', 5], ['14/9/2026', 5], ['حسب الاتفاق', 0]] },
      { y: 675, pieces: [['رقم الجوال', 5], ['0546796367', 5], ['مدير المشروع', 0]] },
      { y: 640, pieces: [['تبدأ من', 5], ['39', 5], ['درهما للدرجة المريحة', 5], ['و', 0.5], ['109', 5], ['دراهم للمميزة', 0]] },
      { y: 605, pieces: [['خلال سنة', 5], ['٢٠٢٦', 5], ['ارتفعت المبيعات', 0]] },
      { y: 570, pieces: [['يرجى تقديم المستندات المطلوبة إلى قسم المحاسبة', 0]] }
    ]
    const result = await applyOperation(await scan(lines), { op: 'ocr' })
    const doc = openPdf(result.bytes)
    try {
      const text = extractText(doc, 0)
      const found = extractLines(doc, 0)
      for (const number of ['2,370,259.82', '1997', '14/9/2026', '0546796367', '39', '109', '٢٠٢٦']) expect(searchLines(found, number, 0), `${number} in ${text}`).toHaveLength(1)
      expect(text).not.toContain('1099')
      // The words beside the numbers, and a line that has none, read as before.
      for (const word of ['الإجمالي', 'الوزراء', 'الاتفاق', 'المشروع', 'المستندات المطلوبة']) expect(searchLines(found, word, 0), `${word} in ${text}`).toHaveLength(1)
      expect(text.match(/[0-9٠-٩]+/g)?.join('').length).toBe('2370259.82'.length - 1 + 4 + 7 + 10 + 2 + 3 + 4)
      // Marked where it stands: right of its own line's last word, left of its first.
      const box = searchLines(found, '1997', 0)[0]!.boxes[0]!
      expect(box[0]).toBeGreaterThan(searchLines(found, 'الوزراء', 0)[0]!.boxes[0]![2] - 1)
      expect(box[2]).toBeLessThan(searchLines(found, 'القرار', 0)[0]!.boxes[0]![0] + 1)
    } finally {
      free(doc)
    }
  }, 120_000)
})
