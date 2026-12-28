import { describe, expect, it } from 'vitest'
import { addFormFields } from '@engine/forms'
import { addMarkup, pageMarkups, reviseMarkup, type Markup } from '@engine/markup'
import { free, mupdf, newPdf, openPdf } from '@engine/mupdf'

/**
 * Pages with units larger than a point (/UserUnit, on large drawings): line widths and text sizes
 * are those chosen, as on any other page (docs/decisions.md §155).
 */

/** A blank page shown 400 × 400 points, whatever its unit. */
function blank(unit: number, freeText = false): Uint8Array {
  const doc = newPdf()
  try {
    doc.insertPage(-1, doc.addPage([0, 0, 400 / unit, 400 / unit], 0, {}, ''))
    const page = doc.findPage(0)
    if (unit !== 1) page.put('UserUnit', unit)
    if (freeText) {
      // As another program writes it: 16 points as shown.
      const box = doc.newDictionary()
      box.put('Type', doc.newName('Annot'))
      box.put('Subtype', doc.newName('FreeText'))
      const rect = doc.newArray()
      for (const v of [40, 200, 360, 300]) rect.push(v / unit)
      box.put('Rect', rect)
      box.put('DA', doc.newString(`/Helv ${16 / unit} Tf 0 g`))
      box.put('Contents', doc.newString('Before'))
      const annots = doc.newArray()
      annots.push(doc.addObject(box))
      page.put('Annots', annots)
    }
    return new Uint8Array(doc.saveToBuffer('').asUint8Array())
  } finally {
    free(doc)
  }
}

/** How many of the page's rows, as shown, are inked in the column at `x`. */
function inked(bytes: Uint8Array, x: number, from: number, to: number): number {
  const doc = openPdf(bytes)
  const page = doc.loadPage(0)
  const pix = page.toPixmap(mupdf.Matrix.scale(4, 4), mupdf.ColorSpace.DeviceGray, false, true)
  try {
    const px = pix.getPixels()
    let n = 0
    for (let y = from * 4; y < to * 4; y++) if (px[y * pix.getStride() + x * 4]! < 200) n++
    return n / 4
  } finally {
    free(pix, page, doc)
  }
}

describe('a page with large units', () => {
  const shapes: Markup[] = [
    { kind: 'rect', rect: [100, 100, 300, 300], colour: [0, 0, 0], width: 4 },
    { kind: 'line', from: [100, 102], to: [300, 102], colour: [0, 0, 0], width: 4 },
    { kind: 'ink', strokes: [[[100, 102], [300, 102]]], colour: [0, 0, 0], width: 4 }
  ]
  it.each(shapes)('draws a $kind as thick as chosen', (shape) => {
    const plain = inked(addMarkup(blank(1), 0, shape).bytes, 200, 80, 130)
    expect(plain).toBeCloseTo(4, 0)
    expect(inked(addMarkup(blank(2.5), 0, shape).bytes, 200, 80, 130)).toBeCloseTo(plain, 0)
  })

  it('keeps the text size of another program’s text box when its words change', async () => {
    const heights: number[] = []
    for (const unit of [1, 2]) {
      const src = blank(unit, true)
      const doc = openPdf(src)
      const { index, box } = pageMarkups(doc, 0)[0]!
      free(doc)
      const out = await reviseMarkup(src, 0, index, box, { text: 'lllllllllllllllllllllll' })
      let rows = 0
      for (let x = 42; x < 60; x++) rows = Math.max(rows, inked(out, x, 100, 200))
      heights.push(rows)
    }
    expect(heights[0]).toBeGreaterThan(5)
    expect(Math.abs(heights[1]! - heights[0]!)).toBeLessThan(1)
  })

  it('sizes a new dropdown’s text for the box as shown', () => {
    const size = (unit: number): number => {
      const doc = openPdf(addFormFields(blank(unit), [{ page: 0, kind: 'dropdown', name: 'a', box: [50, 50, 250, 70], options: ['One'] }]))
      try {
        const da = doc.getTrailer().get('Root').get('AcroForm').get('Fields').get(0).get('DA').asString()
        return Number(/([\d.]+) Tf/.exec(da)![1]) * unit
      } finally {
        free(doc)
      }
    }
    expect([size(1), size(2)]).toEqual([12, 12])
  })
})
