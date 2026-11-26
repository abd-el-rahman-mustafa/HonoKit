import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { documentFonts, embeddedFaces, embeddedFont } from '@engine/docfonts'
import { free, mupdf, newPdf, type PdfDoc } from '@engine/mupdf'

const noto = readFileSync(join(__dirname, '..', 'resources', 'fonts', 'NotoSans-Regular.ttf'))

/**
 * A page whose text is set in an embedded TrueType font named `name`, drawn invisibly (3 Tr) as a
 * scan's OCR layer is. OCR tools name such a font GlyphlessFont or HiddenHorzOCR: it maps every
 * letter to one empty or rectangle glyph, there for selecting and searching, never for showing.
 */
function pageWithFont(name: string): PdfDoc {
  const doc = newPdf()
  const font = doc.addSimpleFont(new mupdf.Font('X', noto))
  const dict = font.resolve()
  dict.put('BaseFont', doc.newName(name))
  dict.get('FontDescriptor').put('FontName', doc.newName(name))
  const fonts = doc.newDictionary()
  fonts.put('F1', font)
  const resources = doc.newDictionary()
  resources.put('Font', fonts)
  const page = doc.addPage([0, 0, 300, 200], 0, resources, 'BT /F1 12 Tf 3 Tr 20 100 Td (Scanned words) Tj ET')
  doc.insertPage(-1, page)
  return doc
}

describe('fonts of an OCR text layer are never reused for new visible text', () => {
  for (const name of ['GlyphlessFont', 'ABCDEF+GlyphlessFont', 'Glyphless', 'HiddenHorzOCR', 'HiddenVertOCR']) {
    it(`${name} is not offered as the paragraph's own font`, () => {
      const doc = pageWithFont(name)
      try {
        const family = name.replace(/^[A-Z]{6}\+/, '')
        expect(embeddedFont(doc, 0, family, false, false)).toBeNull()
        expect(embeddedFaces(doc, 0, family)).toEqual([])
        expect(documentFonts(doc).find((f) => f.name === family)?.reusable).toBe(false)
      } finally {
        free(doc)
      }
    })
  }

  it('an ordinary embedded font still is', () => {
    const doc = pageWithFont('NotoSans-Regular')
    try {
      expect(embeddedFont(doc, 0, 'NotoSans', false, false)).not.toBeNull()
      expect(documentFonts(doc).find((f) => f.name === 'NotoSans-Regular')?.reusable).toBe(true)
    } finally {
      free(doc)
    }
  })
})
