import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { documentFonts, embeddedFont } from '@engine/docfonts'
import { repairLigatures } from '@engine/ligatures'
import { free, mupdf, newPdf, type PdfDoc } from '@engine/mupdf'
import { nativeFont } from '@engine/nativefont'
import { browserFont } from '@engine/webfont'

const noto = readFileSync(join(__dirname, '..', 'resources', 'fonts', 'NotoSans-Regular.ttf'))

/**
 * A page whose words are in a form inside a form, as a page placed on another twice over leaves
 * them. The outer form also names itself, as a damaged file can.
 */
function nested(change: (doc: PdfDoc, font: mupdf.PDFObject) => void = () => undefined): PdfDoc {
  const doc = newPdf()
  const font = doc.addSimpleFont(new mupdf.Font('NotoSans-Regular', noto))
  change(doc, font.resolve())
  const form = (content: string, resources: mupdf.PDFObject): mupdf.PDFObject => {
    const dict = doc.newDictionary()
    dict.put('Type', doc.newName('XObject'))
    dict.put('Subtype', doc.newName('Form'))
    const box = doc.newArray()
    for (const n of [0, 0, 300, 200]) box.push(n)
    dict.put('BBox', box)
    dict.put('Resources', resources)
    return doc.addStream(content, dict)
  }
  const fonts = doc.newDictionary()
  fonts.put('F1', font)
  const deep = doc.newDictionary()
  deep.put('Font', fonts)
  const inner = form('BT /F1 12 Tf 20 100 Td (Placed twice) Tj ET', deep)
  const forms = doc.newDictionary()
  forms.put('X1', inner)
  const middle = doc.newDictionary()
  middle.put('XObject', forms)
  const outer = form('/X1 Do', middle)
  outer.get('Resources').get('XObject').put('X0', outer)
  const top = doc.newDictionary()
  top.put('X0', outer)
  const resources = doc.newDictionary()
  resources.put('XObject', top)
  doc.insertPage(-1, doc.addPage([0, 0, 300, 200], 0, resources, '/X0 Do'))
  return doc
}

function on<T>(doc: PdfDoc, run: (doc: PdfDoc) => T): T {
  try {
    return run(doc)
  } finally {
    free(doc)
  }
}

describe('fonts named only by a form inside a form', () => {
  it('are listed in the document properties', () => {
    expect(on(nested(), (doc) => documentFonts(doc).map((f) => [f.name, f.embedded]))).toEqual([['NotoSans-Regular', true]])
  })

  it('are used for new words', () => {
    const seen = new Set([0x50, 0x6c])
    on(nested(), (doc) => {
      expect(embeddedFont(doc, 0, 'NotoSans', false, false)).not.toBeNull()
      expect(nativeFont(doc, 0, 'NotoSans-Regular', seen)?.glyphs.size).toBeGreaterThan(0)
      expect(browserFont(doc, 0, 'NotoSans-Regular', seen, { bold: false, italic: false, family: 'NotoSans' })).not.toBeNull()
    })
  })

  it('have their ligature maps repaired', () => {
    const doc = nested((d, font) => {
      const diff = d.newArray()
      diff.push(1)
      diff.push(d.newName('f_t'))
      const enc = d.newDictionary()
      enc.put('Differences', diff)
      font.put('Encoding', enc)
      font.put('ToUnicode', d.addStream('1 beginbfchar\n<01> <0074>\nendbfchar', d.newDictionary()))
    })
    expect(on(doc, repairLigatures)).toBe(1)
  })
})
