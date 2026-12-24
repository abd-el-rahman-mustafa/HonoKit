import bidiFactory from 'bidi-js'
import { describe, expect, it } from 'vitest'
import { directedRuns } from '@engine/office/bidiruns'
import { clustersOf, readingOrder, type Placed } from '@engine/readorder'

/** Ranges and tolerances on Arabic lines keep the order they were typed in. */

const bidi = bidiFactory()

/** The characters of a right-to-left line as the bidi algorithm draws them, left to right. */
function drawn(typed: string): string {
  const levels = bidi.getEmbeddingLevels(typed, 'rtl')
  return bidi
    .getReorderedIndices(typed, levels)
    .map((i) => (levels.levels[i]! % 2 ? (bidi.getMirroredCharacter(typed[i]!) ?? typed[i]!) : typed[i]!))
    .join('')
}

function read(shown: string): string {
  const glyphs: Placed[] = [...shown].map((c, i) => ({ c, width: 6, box: [i * 6, 0, i * 6 + 6, 10], size: 10 }))
  return readingOrder(clustersOf(glyphs))
    .glyphs.map((g) => g.c)
    .join('')
}

describe('numbers with a hyphen or a sign between them, on a right-to-left line', () => {
  it('are read as typed after Arabic letters', () => {
    for (const typed of [
      'الصفحات 12-15 فقط',
      'من 1.5-2.5 متر',
      'يوم 24-12-2026',
      'باب D01 من 5-6 قطع بسماكة 20±1 مم',
      'من ١٫٥-٢٫٥ متر',
      'هاتف 04-1234567',
      'هاتف +971 4 123 4567',
      'هاتف +971-4-1234567'
    ])
      expect(read(drawn(typed)), typed).toBe(typed)
  })

  it('stay whole after a Hebrew letter, unless their digits are Arabic-Indic', () => {
    for (const typed of ['מידות 5-6 מטר', 'מידות 900±2 מטר', 'מידות ١٢-٣٤ מטר']) expect(read(drawn(typed)), typed).toBe(typed)
  })

  it('leave sizes, dates, times, codes and names as they were', () => {
    for (const typed of ['مقاس 900 × 2100 مم', 'في 24/12/2026 الساعة 10:30', 'السعر 1,250.50 درهم', 'رقم INV-2026-000024 هنا', 'الباب D-01 مقاس 1,200 × 2,100 مم', '12-15 صفحة', 'نسخة PDF 12-15 فقط'])
      expect(read(drawn(typed)), typed).toBe(typed)
  })

  it('keep a phone number that a program drew from the left', () => {
    expect(read('04-1234567 فتاه')).toBe('هاتف 04-1234567')
    expect(read('784-1990-1234567-1 مقر')).toBe('رقم 784-1990-1234567-1')
  })

  it('look in Word as they did on the page', () => {
    const run = { text: 'الصفحات 12-15 فقط' } as Parameters<typeof directedRuns>[0][number]
    expect(directedRuns([run], true, 'lrm').filter((r) => !r.rtl).map((r) => r.text)).toEqual(['12', '15'])
    const phone = { text: 'هاتف 04-1234567' } as typeof run
    expect(directedRuns([phone], true, 'lrm').filter((r) => !r.rtl).map((r) => r.text)).toEqual(['04-1234567'])
  })
})
