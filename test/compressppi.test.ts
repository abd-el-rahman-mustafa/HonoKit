import { describe, expect, it } from 'vitest'
import { compressPdf, type CompressLevel } from '@engine/compress'
import { free, mupdf, openPdf } from '@engine/mupdf'

/**
 * Compress judges a picture by its resolution where it is drawn, not by its pixels alone: a
 * newspaper scan stays as readable as an A4 one (docs/decisions.md §160).
 */

function noise(w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h)
  let seed = 987654
  for (let i = 0; i < out.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    out[i] = ((i % w) * 180) / w + ((seed >> 8) & 63)
  }
  return out
}

interface Page {
  size: [number, number]
  content: string
  tweak?: (page: mupdf.PDFObject, doc: mupdf.PDFDocument, image: mupdf.PDFObject) => void
}

/** Pages drawing one grey picture, /Im0, of `w` × `h` pixels. */
function build(w: number, h: number, pages: Page[]): Uint8Array {
  const doc = new mupdf.PDFDocument()
  try {
    const dict = doc.newDictionary()
    for (const [key, value] of [['Type', 'XObject'], ['Subtype', 'Image'], ['ColorSpace', 'DeviceGray']] as const) dict.put(key, doc.newName(value))
    dict.put('Width', w)
    dict.put('Height', h)
    dict.put('BitsPerComponent', 8)
    const image = doc.addStream(noise(w, h), dict)
    for (const { size, content, tweak } of pages) {
      const resources = doc.newDictionary()
      const xobjects = doc.newDictionary()
      xobjects.put('Im0', image)
      resources.put('XObject', xobjects)
      const page = doc.addPage([0, 0, ...size], 0, resources, content)
      tweak?.(page, doc, image)
      doc.insertPage(-1, page)
    }
    return new Uint8Array(doc.saveToBuffer('compress').asUint8Array())
  } finally {
    doc.destroy()
  }
}

/** The picture's pixels after compressing, and whether it became a JPEG. */
function after(bytes: Uint8Array, level: CompressLevel): { width: number; height: number; jpeg: boolean } {
  const doc = openPdf(compressPdf(bytes, level).bytes)
  try {
    const image = doc.findPage(0).get('Resources').get('XObject').get('Im0').resolve()
    return { width: image.get('Width').asNumber(), height: image.get('Height').asNumber(), jpeg: image.get('Filter').isName() && image.get('Filter').asName() === 'DCTDecode' }
  } finally {
    free(doc)
  }
}

const full = (w: number, h: number): Page => ({ size: [w, h], content: `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q` })

describe('compress: the resolution of a picture', () => {
  it('is the same on a large page as on a small one', () => {
    // 200 pixels an inch, on 5 × 5 in and on 15 × 22 in.
    expect(after(build(1000, 1000, [full(360, 360)]), 'medium')).toEqual({ width: 750, height: 750, jpeg: true })
    const large = build(3000, 4400, [full(1080, 1584)])
    expect(after(large, 'medium')).toEqual({ width: 2250, height: 3300, jpeg: true })
    expect(after(large, 'high')).toEqual({ width: 1500, height: 2200, jpeg: true })
    expect(after(large, 'low')).toEqual({ width: 3000, height: 4400, jpeg: true })
  })

  it('is that of its largest use, turned or not', () => {
    const small: Page = { size: [600, 600], content: 'q 72 0 0 72 10 10 cm /Im0 Do Q' }
    const turned: Page = { size: [600, 600], content: 'q 0 360 -360 0 400 10 cm /Im0 Do Q' }
    expect(after(build(1200, 1200, [small]), 'medium').width).toBe(150)
    expect(after(build(1200, 1200, [small, turned]), 'medium').width).toBe(750)
    // A page in units of five points: the picture is five times as large as it says.
    const scaled: Page = { ...small, tweak: (page) => page.put('UserUnit', 5) }
    expect(after(build(1200, 1200, [scaled]), 'medium').width).toBe(750)
  })

  it('is never raised, and hardly finer than asked keeps its pixels', () => {
    expect(after(build(500, 500, [full(600, 600)]), 'low')).toEqual({ width: 500, height: 500, jpeg: true })
    expect(after(build(800, 800, [full(360, 360)]), 'medium').width).toBe(800) // 160 to 150
  })

  it('counts a picture in a comment, and leaves alone one that is drawn nowhere', () => {
    const stamp: Page = {
      size: [600, 600],
      content: '',
      tweak: (page, doc, image) => {
        const resources = doc.newDictionary()
        const xobjects = doc.newDictionary()
        xobjects.put('Im0', image)
        resources.put('XObject', xobjects)
        const form = doc.newDictionary()
        form.put('Type', doc.newName('XObject'))
        form.put('Subtype', doc.newName('Form'))
        const box = doc.newArray()
        for (const v of [0, 0, 360, 360]) box.push(v)
        form.put('BBox', box)
        form.put('Resources', resources)
        const annot = doc.newDictionary()
        annot.put('Type', doc.newName('Annot'))
        annot.put('Subtype', doc.newName('Stamp'))
        annot.put('Rect', box)
        annot.put('F', 4)
        const ap = doc.newDictionary()
        ap.put('N', doc.addStream('q 360 0 0 360 0 0 cm /Im0 Do Q', form))
        annot.put('AP', ap)
        const annots = doc.newArray()
        annots.push(doc.addObject(annot))
        page.put('Annots', annots)
      }
    }
    expect(after(build(1200, 1200, [stamp]), 'medium').width).toBe(750)
    expect(after(build(1200, 1200, [{ size: [600, 600], content: '' }]), 'medium')).toEqual({ width: 1200, height: 1200, jpeg: true })
  })
})
